import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type Database from "better-sqlite3";
import { loadConfig, PROJECT_ROOT } from "../../config.js";
import { getDb } from "../../db/index.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";

export type FeedbackKind =
  | "topic_reject"
  | "topic_approve_note"
  | "script_ok"
  | "script_edit"
  | "script_rewrite";

export type PendingKind = "topic_reject" | "script_edit" | "script_rewrite";

export interface OwnerFeedbackRow {
  id: number;
  kind: FeedbackKind;
  topic_id: number | null;
  content_pack_id: number | null;
  tags_json: string;
  comment: string;
  created_at: string;
}

export interface PendingReply {
  chat_id: string;
  user_id: number | null;
  kind: PendingKind;
  topic_id: number | null;
  content_pack_id: number | null;
  prompt_message_id: number | null;
  created_at: string;
}

export function ownerFeedbackPath(): string {
  const config = loadConfig();
  return resolve(dirname(config.paths.channel_bible), "OWNER_FEEDBACK.md");
}

export function insertFeedback(
  db: Database.Database,
  input: {
    kind: FeedbackKind;
    topicId?: number | null;
    contentPackId?: number | null;
    tags?: string[];
    comment: string;
  },
): number {
  const result = db
    .prepare(
      `INSERT INTO owner_feedback (kind, topic_id, content_pack_id, tags_json, comment)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      input.kind,
      input.topicId ?? null,
      input.contentPackId ?? null,
      JSON.stringify(input.tags ?? []),
      input.comment.trim(),
    );
  return Number(result.lastInsertRowid);
}

export function listRecentFeedback(
  db: Database.Database,
  limit = 40,
): OwnerFeedbackRow[] {
  return db
    .prepare(
      `SELECT id, kind, topic_id, content_pack_id, tags_json, comment, created_at
       FROM owner_feedback
       ORDER BY id DESC
       LIMIT ?`,
    )
    .all(limit) as OwnerFeedbackRow[];
}

export function feedbackCount(db: Database.Database): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM owner_feedback`).get() as { n: number };
  return row.n;
}

/** Текст для промптов: свежий фидбек + сводка OWNER_FEEDBACK.md. */
export function formatOwnerLessonsForPrompt(
  db: Database.Database,
  opts?: { maxChars?: number; recentLimit?: number },
): string {
  const maxChars = opts?.maxChars ?? 3500;
  const recentBudget = Math.floor(maxChars * 0.55);
  const partsRecent: string[] = [];
  const partsCompiled: string[] = [];

  const recent = listRecentFeedback(db, opts?.recentLimit ?? 25);
  if (recent.length > 0) {
    partsRecent.push("=== OWNER FEEDBACK (последние) ===");
    for (const row of recent.slice().reverse()) {
      const tags = safeTags(row.tags_json);
      const tagStr = tags.length ? ` [${tags.join(", ")}]` : "";
      const ref =
        row.topic_id != null
          ? `тема #${row.topic_id}`
          : row.content_pack_id != null
            ? `pack #${row.content_pack_id}`
            : "";
      const comment = row.comment || "(без текста)";
      partsRecent.push(`- ${row.kind}${tagStr}${ref ? ` · ${ref}` : ""}: ${comment}`);
    }
  }

  const filePath = ownerFeedbackPath();
  if (existsSync(filePath)) {
    const compiled = readFileSync(filePath, "utf8").trim();
    if (compiled) {
      partsCompiled.push("=== OWNER FEEDBACK (сводка) ===", compiled);
    }
  }

  if (partsRecent.length === 0 && partsCompiled.length === 0) return "";

  let recentText = partsRecent.join("\n");
  if (recentText.length > recentBudget) {
    recentText = recentText.slice(0, recentBudget) + "\n…";
  }
  const rest = Math.max(400, maxChars - recentText.length - 2);
  let compiledText = partsCompiled.join("\n");
  if (compiledText.length > rest) {
    compiledText = compiledText.slice(0, rest) + "\n…";
  }

  return [recentText, compiledText].filter(Boolean).join("\n\n");
}

function safeTags(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

export function setPendingReply(
  db: Database.Database,
  input: {
    chatId: string | number;
    userId?: number | null;
    kind: PendingKind;
    topicId?: number | null;
    contentPackId?: number | null;
    promptMessageId?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO pending_tg_replies (chat_id, user_id, kind, topic_id, content_pack_id, prompt_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id) DO UPDATE SET
       user_id = excluded.user_id,
       kind = excluded.kind,
       topic_id = excluded.topic_id,
       content_pack_id = excluded.content_pack_id,
       prompt_message_id = excluded.prompt_message_id,
       created_at = datetime('now')`,
  ).run(
    String(input.chatId),
    input.userId ?? null,
    input.kind,
    input.topicId ?? null,
    input.contentPackId ?? null,
    input.promptMessageId ?? null,
  );
}

export function getPendingReply(
  db: Database.Database,
  chatId: string | number,
): PendingReply | undefined {
  return db
    .prepare(`SELECT * FROM pending_tg_replies WHERE chat_id = ?`)
    .get(String(chatId)) as PendingReply | undefined;
}

export function clearPendingReply(db: Database.Database, chatId: string | number): void {
  db.prepare(`DELETE FROM pending_tg_replies WHERE chat_id = ?`).run(String(chatId));
}

/**
 * Сжимает накопленный фидбек в channel-bible/OWNER_FEEDBACK.md
 * (правила для filter/score/script).
 */
export async function compileOwnerFeedback(opts?: {
  db?: Database.Database;
  limit?: number;
}): Promise<{ path: string; count: number; chars: number }> {
  const db = opts?.db ?? getDb();
  const log = getLogger("feedback");
  const rows = listRecentFeedback(db, opts?.limit ?? 60);
  const path = ownerFeedbackPath();

  if (rows.length === 0) {
    mkdirSync(dirname(path), { recursive: true });
    const stub =
      "# Owner Feedback\n\nПока пусто. Отклоняй темы с комментарием в Telegram — затем /learn.\n";
    writeFileSync(path, stub, "utf8");
    return { path, count: 0, chars: stub.length };
  }

  const lines = rows
    .slice()
    .reverse()
    .map((r) => {
      const tags = safeTags(r.tags_json);
      return `- kind=${r.kind} topic=${r.topic_id ?? "-"} tags=${tags.join("|") || "-"} :: ${r.comment || "(пусто)"}`;
    })
    .join("\n");

  let body: string;
  try {
    const config = loadConfig();
    const res = await chatCompletion({
      module: "owner-feedback-learn",
      model: config.llm.filter_model,
      messages: [
        {
          role: "system",
          content: [
            "Ты редактор channel-bible для YouTube Shorts «ВСЕ НА ФУТБОЛ».",
            "По списку фидбека владельца собери краткие ПРАВИЛА на русском.",
            "Формат markdown:",
            "## Не брать в темы",
            "## Как оценивать freshness/hook",
            "## Как писать сценарий и хуки",
            "## Запрещённые формулировки / тон",
            "Только императивные правила, без воды. 15–40 пунктов суммарно.",
          ].join("\n"),
        },
        {
          role: "user",
          content: `Фидбек владельца (новые сверху в исходнике — ниже хронология):\n${lines}`,
        },
      ],
      maxTokens: 2000,
      temperature: 0.2,
    });
    body = res.content.trim();
    if (!body.startsWith("#")) {
      body = `# Owner Feedback\n\n${body}`;
    }
  } catch (err) {
    log.warn({ err }, "LLM compile failed, writing raw digest");
    body = [
      "# Owner Feedback (сырой дайджест)",
      "",
      "LLM-сводка не удалась — ниже сырые комментарии.",
      "",
      lines,
      "",
    ].join("\n");
  }

  mkdirSync(dirname(path), { recursive: true });
  const header = `<!-- auto-generated ${new Date().toISOString()} · ${rows.length} feedback rows · do not edit by hand without /learn -->\n`;
  writeFileSync(path, `${header}${body}\n`, "utf8");
  log.info({ path, count: rows.length, chars: body.length }, "OWNER_FEEDBACK.md updated");
  return { path, count: rows.length, chars: body.length };
}

/** Путь относительно PROJECT_ROOT — для README. */
export function ownerFeedbackRelPath(): string {
  return ownerFeedbackPath().replace(PROJECT_ROOT + "/", "");
}
