import { getEnv } from "../config.js";
import { getDb } from "../db/index.js";
import { getLogger } from "../logger.js";
import {
  clearPendingReply,
  compileOwnerFeedback,
  feedbackCount,
  getPendingReply,
  insertFeedback,
  setPendingReply,
  type PendingKind,
} from "../modules/feedback/index.js";
import {
  advanceTrainAfterReview,
  getTrainSession,
  startTrainSession,
  stopTrainSession,
} from "../modules/train/index.js";
import { runScriptDesk } from "../modules/script-desk/index.js";
import { setTopicStatus } from "../modules/topic-scoring/index.js";
import {
  answerCallbackQuery,
  editMessageText,
  getUpdates,
  sendTelegramMessage,
  type TgUpdate,
} from "./client.js";
import type Database from "better-sqlite3";
import type { Logger } from "pino";

const REJECT_TAGS = [
  { id: "ретро", label: "🏛 Ретро" },
  { id: "не_наше", label: "🚫 Не наше" },
  { id: "слабо", label: "😴 Слабо" },
  { id: "слухи", label: "👂 Слухи" },
  { id: "рпл", label: "🇷🇺 РПЛ" },
] as const;

async function maybeAdvanceTrain(
  db: Database.Database,
  chatId: string | number,
  topicId: number | null | undefined,
): Promise<void> {
  const session = getTrainSession(db, chatId);
  if (!session?.active) return;
  if (topicId != null && session.current_topic_id != null && topicId !== session.current_topic_id) {
    return;
  }
  await advanceTrainAfterReview(db, chatId);
}

/** Старые callback после рестарта — не роняем listener. */
async function softAnswer(id: string, text?: string): Promise<void> {
  try {
    await answerCallbackQuery(id, text);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/query is too old|query ID is invalid/i.test(msg)) return;
    getLogger("tg-listen").warn({ err: msg }, "answerCallbackQuery failed");
  }
}

function isOwnerChat(chatId: string | number): boolean {
  const env = getEnv();
  return String(chatId) === String(env.telegramChatId);
}

/**
 * Long-poll: темы, фидбек, правки сценария, /learn.
 * Ошибки по одному update не роняют процесс.
 */
export async function runTelegramListener(opts?: {
  once?: boolean;
  maxIdleRounds?: number;
}): Promise<{ handled: number }> {
  const log = getLogger("tg-listen");
  const db = getDb();
  let offset = 0;
  let handled = 0;
  let idle = 0;
  const maxIdle = opts?.maxIdleRounds ?? (opts?.once ? 1 : Infinity);

  log.info("telegram listener started (feedback enabled)");

  while (idle < maxIdle) {
    let updates: TgUpdate[] = [];
    try {
      updates = await getUpdates(offset, opts?.once ? 2 : 25);
    } catch (err) {
      log.error({ err }, "getUpdates failed");
      await new Promise((r) => setTimeout(r, 3000));
      idle++;
      continue;
    }

    if (updates.length === 0) {
      idle++;
      if (opts?.once) break;
      continue;
    }
    idle = 0;

    for (const u of updates) {
      offset = Math.max(offset, u.update_id + 1);
      try {
        await handleUpdate(u, db, log);
        handled++;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error({ err: message, update_id: u.update_id }, "update handling failed");
      }
    }

    if (opts?.once) break;
  }

  return { handled };
}

async function handleUpdate(
  u: TgUpdate,
  db: Database.Database,
  log: Logger,
): Promise<void> {
  if (u.message) {
    await handleMessage(u, db, log);
    return;
  }
  if (u.callback_query) {
    await handleCallback(u, db, log);
  }
}

async function handleMessage(
  u: TgUpdate,
  db: Database.Database,
  log: Logger,
): Promise<void> {
  const msg = u.message;
  if (!msg?.text) return;
  if (!isOwnerChat(msg.chat.id)) {
    log.warn({ chatId: msg.chat.id }, "ignore non-owner chat");
    return;
  }

  const text = msg.text.trim();
  const lower = text.toLowerCase();

  if (lower === "/train" || lower === "/calibrate" || lower.startsWith("/train ")) {
    const noFilter = lower.includes("raw") || lower.includes("nofilter");
    await startTrainSession({
      db,
      chatId: msg.chat.id,
      refreshNews: true,
      useOwnerFilter: !noFilter,
      limit: 25,
      scanLimit: 100,
      roundLabel: noFilter ? "Калибровка (без фильтра)" : "Калибровка #2",
    });
    return;
  }

  if (lower === "/stop") {
    stopTrainSession(db, msg.chat.id);
    clearPendingReply(db, msg.chat.id);
    await sendTelegramMessage("⏹ Калибровка остановлена. /train — снова · /learn — сжать правила.");
    return;
  }

  if (lower === "/learn" || lower.startsWith("/learn ")) {
    await sendTelegramMessage("🧠 Сжимаю фидбек в OWNER_FEEDBACK.md…");
    const result = await compileOwnerFeedback({ db });
    await sendTelegramMessage(
      `✅ Сводка готова (${result.count} записей, ${result.chars} симв.)\n${result.path}\nДальше filter/score/script подхватят автоматически.`,
    );
    return;
  }

  if (lower === "/feedback" || lower === "/fb") {
    const n = feedbackCount(db);
    const pending = getPendingReply(db, msg.chat.id);
    const train = getTrainSession(db, msg.chat.id);
    await sendTelegramMessage(
      [
        `📚 Фидбек в БД: ${n}`,
        pending
          ? `⏳ Жду комментарий: ${pending.kind} (тема ${pending.topic_id ?? "—"} / pack ${pending.content_pack_id ?? "—"})`
          : "⏳ Pending: нет",
        train?.active
          ? `🎓 Калибровка: ${train.reviewed} разобрано, позиция ${train.cursor + 1}`
          : "🎓 Калибровка: не активна",
        "",
        "/train — лента одна-за-одной · /stop · /learn · /skip",
      ].join("\n"),
    );
    return;
  }

  if (lower === "/skip" || lower === "/cancel") {
    const pending = getPendingReply(db, msg.chat.id);
    if (!pending) {
      // в train без pending — просто следующая
      const train = getTrainSession(db, msg.chat.id);
      if (train?.active && train.current_topic_id != null) {
        setTopicStatus(db, train.current_topic_id, "rejected");
        insertFeedback(db, {
          kind: "topic_reject",
          topicId: train.current_topic_id,
          comment: "(skip)",
        });
        await sendTelegramMessage("⏭ Пропуск → следующая");
        await advanceTrainAfterReview(db, msg.chat.id);
        return;
      }
      await sendTelegramMessage("Нечего пропускать — pending пуст.");
      return;
    }
    clearPendingReply(db, msg.chat.id);
    if (pending.kind === "topic_reject" && pending.topic_id != null) {
      insertFeedback(db, {
        kind: "topic_reject",
        topicId: pending.topic_id,
        comment: "(без комментария)",
      });
      await sendTelegramMessage(`⏭ Пропущено (${pending.kind}).`);
      await maybeAdvanceTrain(db, msg.chat.id, pending.topic_id);
      return;
    }
    await sendTelegramMessage(`⏭ Пропущено (${pending.kind}).`);
    return;
  }

  const pending = getPendingReply(db, msg.chat.id);
  if (!pending) return;

  clearPendingReply(db, msg.chat.id);
  await applyPendingComment(db, log, pending, text, msg.chat.id);
}

async function applyPendingComment(
  db: Database.Database,
  log: Logger,
  pending: {
    kind: PendingKind;
    topic_id: number | null;
    content_pack_id: number | null;
  },
  comment: string,
  chatId: string | number,
): Promise<void> {
  if (pending.kind === "topic_reject") {
    insertFeedback(db, {
      kind: "topic_reject",
      topicId: pending.topic_id,
      comment,
    });
    await sendTelegramMessage(
      `💾 Отклонение #${pending.topic_id} записано.\n«${comment.slice(0, 200)}»`,
    );
    await maybeAdvanceTrain(db, chatId, pending.topic_id);
    return;
  }

  if (pending.kind === "script_edit") {
    insertFeedback(db, {
      kind: "script_edit",
      topicId: pending.topic_id,
      contentPackId: pending.content_pack_id,
      comment,
    });
    await sendTelegramMessage(
      `💾 Правки к pack #${pending.content_pack_id} записаны (без перегенерации).\nДля переписывания — кнопка 🔄.\n/learn — обновить сводку.`,
    );
    return;
  }

  if (pending.kind === "script_rewrite") {
    const topicId = pending.topic_id;
    if (topicId == null) {
      await sendTelegramMessage("Нет topic_id для rewrite.");
      return;
    }
    insertFeedback(db, {
      kind: "script_rewrite",
      topicId,
      contentPackId: pending.content_pack_id,
      comment,
    });
    await sendTelegramMessage(`🔄 Переписываю тему #${topicId} с учётом правок…`);
    try {
      const beforePackId = pending.content_pack_id;
      const beforeRow = beforePackId
        ? (db
            .prepare(`SELECT script_json FROM content_packs WHERE id = ?`)
            .get(beforePackId) as { script_json: string } | undefined)
        : undefined;
      const beforeJson = beforeRow?.script_json ?? "";

      db.prepare(
        `UPDATE topics SET status = 'approved', updated_at = datetime('now') WHERE id = ?`,
      ).run(topicId);
      const result = await runScriptDesk({
        topicId,
        forceRegenerate: true,
        revisionNote: comment,
      });
      log.info({ result, comment }, "desk rewrite with owner feedback");
      if (!result.ok) {
        await sendTelegramMessage(`⚠️ Desk не закрыл #${topicId}: ${result.reason}`);
      } else if (beforeJson && result.script?.contentPackId) {
        try {
          const { savePairVoiceExample } = await import("../modules/script-desk/voice-examples.js");
          const after = db
            .prepare(`SELECT script_json FROM content_packs WHERE id = ?`)
            .get(result.script.contentPackId) as { script_json: string };
          const hook = (JSON.parse(after.script_json) as { hook?: string }).hook ?? "";
          await savePairVoiceExample(db, {
            topicId,
            contentPackId: result.script.contentPackId,
            hook,
            beforeJson,
            afterJson: after.script_json,
            ownerNote: comment,
            topicType: result.meat?.topic_type,
          });
        } catch (err) {
          log.warn({ err }, "voice pair save failed");
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error({ err: message, topicId }, "rewrite failed");
      await sendTelegramMessage(`⚠️ Rewrite failed: ${message.slice(0, 200)}`);
    }
  }
}

async function handleCallback(
  u: TgUpdate,
  db: Database.Database,
  log: Logger,
): Promise<void> {
  const cb = u.callback_query;
  if (!cb?.data || !cb.message) return;
  if (!isOwnerChat(cb.message.chat.id)) {
    await softAnswer(cb.id, "Только владелец");
    return;
  }

  const data = cb.data;

  // Калибровка /train
  const trainM = /^train:(yes|no|skip|tag):(\d+)(?::(.+))?$/.exec(data);
  if (trainM) {
    await handleTrainAction(
      db,
      log,
      cb,
      trainM[1] as "yes" | "no" | "skip" | "tag",
      Number(trainM[2]),
      trainM[3],
    );
    return;
  }

  // Быстрый тег отклонения
  const tagM = /^fb:t:(\d+):(.+)$/.exec(data);
  if (tagM) {
    const topicId = Number(tagM[1]);
    const tag = tagM[2]!;
    setTopicStatus(db, topicId, "rejected");
    clearPendingReply(db, cb.message.chat.id);
    insertFeedback(db, {
      kind: "topic_reject",
      topicId,
      tags: [tag],
      comment: tag,
    });
    await softAnswer(cb.id, `Тег: ${tag}`);
    await sendTelegramMessage(`💾 #${topicId} · «${tag}»`);
    await maybeAdvanceTrain(db, cb.message.chat.id, topicId);
    return;
  }

  // Pack feedback
  const packM = /^pack:(ok|edit|rewrite):(\d+)$/.exec(data);
  if (packM) {
    await handlePackAction(db, log, cb, packM[1] as "ok" | "edit" | "rewrite", Number(packM[2]));
    return;
  }

  const topicM = /^topic:(approve|reject):(\d+)$/.exec(data);
  if (!topicM) {
    await softAnswer(cb.id, "Неизвестная кнопка");
    return;
  }

  const action = topicM[1] as "approve" | "reject";
  const topicId = Number(topicM[2]);

  if (action === "reject") {
    const ok = setTopicStatus(db, topicId, "rejected");
    await softAnswer(cb.id, ok ? "Почему отклоняем?" : "Тема не найдена");
    if (!ok) return;

    await appendStatusLine(cb, `❌ ОТКЛОНЕНО (@${cb.from.username ?? cb.from.id})`, topicId, log);

    const ask = await sendTelegramMessage(
      [
        `Почему отклоняем тему #${topicId}?`,
        `Напиши текстом (одной фразой) — это пойдёт в обучение модели.`,
        `Или жми тег / /skip`,
      ].join("\n"),
      {
        buttons: [
          REJECT_TAGS.map((t) => ({
            text: t.label,
            callback_data: `fb:t:${topicId}:${t.id}`,
          })),
        ],
      },
    );

    setPendingReply(db, {
      chatId: cb.message.chat.id,
      userId: cb.from.id,
      kind: "topic_reject",
      topicId,
      promptMessageId: ask.messageId ?? null,
    });
    return;
  }

  // approve — в режиме /train не гоняем script, только метка
  const train = getTrainSession(db, cb.message.chat.id);
  const ok = setTopicStatus(db, topicId, "approved");
  if (train?.active && train.current_topic_id === topicId) {
    await softAnswer(cb.id, ok ? "Взяли бы ✓" : "Тема не найдена");
    if (!ok) return;
    insertFeedback(db, {
      kind: "topic_approve_note",
      topicId,
      comment: "train:yes",
    });
    await appendStatusLine(cb, `✅ ВЗЯЛИ БЫ`, topicId, log);
    await advanceTrainAfterReview(db, cb.message.chat.id);
    return;
  }

  await softAnswer(
    cb.id,
    ok ? "Пишу сценарий…" : "Тема не найдена",
  );
  if (!ok) return;

  await appendStatusLine(cb, `✅ ВЗЯТО (@${cb.from.username ?? cb.from.id})`, topicId, log);

  const existing = db
    .prepare(`SELECT id FROM content_packs WHERE topic_id = ? LIMIT 1`)
    .get(topicId) as { id: number } | undefined;
  if (existing) {
    log.info({ topicId, contentPackId: existing.id }, "pack exists, skip generate");
    await sendTelegramMessage(
      `Пакет #${existing.id} уже есть. Кнопки 👍/✏️/🔄 — на сообщении с пакетом (или script -t ${topicId} с force).`,
    );
    return;
  }

  try {
    const result = await runScriptDesk({ topicId, forceRegenerate: false });
    log.info({ result }, "auto script-desk after approve");
    if (!result.ok) {
      await sendTelegramMessage(
        `⚠️ Тема #${topicId}: отдел остановился (${result.reason}).\nПовтор: npx tsx src/cli.ts desk -t ${topicId}`,
      );
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ err: message, topicId }, "script-desk after approve failed");
    await sendTelegramMessage(
      `⚠️ Тема #${topicId}: ошибка отдела — ${message.slice(0, 200)}\nПовтор: npx tsx src/cli.ts desk -t ${topicId}`,
    );
  }
}

async function handleTrainAction(
  db: Database.Database,
  log: Logger,
  cb: NonNullable<TgUpdate["callback_query"]>,
  action: "yes" | "no" | "skip" | "tag",
  topicId: number,
  tag?: string,
): Promise<void> {
  const chatId = cb.message!.chat.id;
  const session = getTrainSession(db, chatId);
  if (!session?.active) {
    await softAnswer(cb.id, "Сессия не активна — /train");
    return;
  }

  if (action === "yes") {
    setTopicStatus(db, topicId, "approved");
    insertFeedback(db, {
      kind: "topic_approve_note",
      topicId,
      comment: "train:yes — взяли бы",
    });
    await softAnswer(cb.id, "✓");
    log.info({ topicId }, "train yes");
    await advanceTrainAfterReview(db, chatId);
    return;
  }

  if (action === "tag" && tag) {
    setTopicStatus(db, topicId, "rejected");
    insertFeedback(db, {
      kind: "topic_reject",
      topicId,
      tags: [tag],
      comment: tag,
    });
    await softAnswer(cb.id, tag);
    await advanceTrainAfterReview(db, chatId);
    return;
  }

  if (action === "skip") {
    setTopicStatus(db, topicId, "rejected");
    insertFeedback(db, {
      kind: "topic_reject",
      topicId,
      comment: "(skip)",
    });
    await softAnswer(cb.id, "⏭");
    await advanceTrainAfterReview(db, chatId);
    return;
  }

  // no — короткий комментарий желателен, но для темпа: сразу спросим одной строкой pending
  setTopicStatus(db, topicId, "rejected");
  await softAnswer(cb.id, "Почему?");
  const ask = await sendTelegramMessage(
    `Почему нет #${topicId}? Одной фразой (или тег на карточке / /skip).`,
  );
  setPendingReply(db, {
    chatId,
    userId: cb.from.id,
    kind: "topic_reject",
    topicId,
    promptMessageId: ask.messageId ?? null,
  });
}

async function handlePackAction(
  db: Database.Database,
  log: Logger,
  cb: NonNullable<TgUpdate["callback_query"]>,
  action: "ok" | "edit" | "rewrite",
  contentPackId: number,
): Promise<void> {
  const pack = db
    .prepare(`SELECT id, topic_id FROM content_packs WHERE id = ?`)
    .get(contentPackId) as { id: number; topic_id: number } | undefined;
  if (!pack) {
    await softAnswer(cb.id, "Пакет не найден");
    return;
  }

  if (action === "ok") {
    insertFeedback(db, {
      kind: "script_ok",
      topicId: pack.topic_id,
      contentPackId,
      comment: "ok",
    });
    try {
      const { savePositiveVoiceExample } = await import("../modules/script-desk/voice-examples.js");
      const row = db
        .prepare(`SELECT script_json FROM content_packs WHERE id = ?`)
        .get(contentPackId) as { script_json: string } | undefined;
      if (row) {
        const script = JSON.parse(row.script_json) as { hook?: string };
        await savePositiveVoiceExample(db, {
          topicId: pack.topic_id,
          contentPackId,
          hook: script.hook ?? "",
          scriptJson: row.script_json,
        });
      }
    } catch (err) {
      log.warn({ err, contentPackId }, "voice example save failed");
    }
    await softAnswer(cb.id, "Принято");
    await sendTelegramMessage(`👍 Pack #${contentPackId} ок — записано (+эталон голоса).`);
    return;
  }

  const kind: PendingKind = action === "edit" ? "script_edit" : "script_rewrite";
  await softAnswer(cb.id, action === "edit" ? "Жду правки…" : "Жду что переписать…");
  const ask = await sendTelegramMessage(
    action === "edit"
      ? `✏️ Правки к pack #${contentPackId} (тема #${pack.topic_id}).\nНапиши, что не так в тексте/тоне/хуке. /skip — отмена.`
      : `🔄 Что переписать в pack #${contentPackId} (тема #${pack.topic_id})?\nОпиши правки — сразу перегенерю. /skip — отмена.`,
  );
  setPendingReply(db, {
    chatId: cb.message!.chat.id,
    userId: cb.from.id,
    kind,
    topicId: pack.topic_id,
    contentPackId,
    promptMessageId: ask.messageId ?? null,
  });
  log.info({ contentPackId, kind }, "awaiting pack feedback");
}

async function appendStatusLine(
  cb: NonNullable<TgUpdate["callback_query"]>,
  label: string,
  topicId: number,
  log: Logger,
): Promise<void> {
  if (!cb.message) return;
  const prev = cb.message.text ?? "";
  if (prev.includes("———")) return;
  const next = `${prev}\n\n———\n${label}`;
  try {
    await editMessageText(cb.message.chat.id, cb.message.message_id, next);
  } catch (err) {
    log.warn({ err, topicId }, "editMessage failed");
  }
}
