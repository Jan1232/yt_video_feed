import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import type { TopicRow } from "../../db/types.js";
import { getLogger } from "../../logger.js";
import { sendTelegramMessage } from "../../telegram/client.js";
import {
  chunkTelegram,
  formatPackMessage,
  packFeedbackButtons,
  runScriptWriter,
  type LlmPack,
  type ScriptWriterResult,
} from "../script-writer/index.js";
import {
  agentFactCheck,
  agentMeat,
  agentResearch,
  classifyTopicType,
  type FactCheckReport,
  type MeatPack,
  type ResearchBundle,
} from "./agents.js";
import { agentVoiceEditor, type VoicePackIn } from "./voice-editor.js";
import {
  extractProperNames,
  runVoicePostCheck,
  type VoiceCheckFail,
} from "./voice-postcheck.js";

export interface ScriptDeskResult {
  topicId: number;
  ok: boolean;
  reason?: string;
  research?: ResearchBundle;
  meat?: MeatPack;
  factcheck?: FactCheckReport;
  script?: ScriptWriterResult;
  voiceFails?: VoiceCheckFail[];
  /** Метрика: PASS на круге 0 (до любых правок editor) */
  voicePassRound0?: boolean;
  voiceRound0FailCodes?: string[];
  voiceEditorRounds?: number;
}

function seedUrls(db: Database.Database, topic: TopicRow): string[] {
  let ids: number[] = [];
  try {
    ids = JSON.parse(topic.raw_item_ids_json) as number[];
  } catch {
    ids = [];
  }
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(`SELECT url FROM raw_items WHERE id IN (${placeholders}) AND url IS NOT NULL`)
    .all(...ids) as { url: string }[];
  return rows.map((r) => r.url).filter(Boolean);
}

function loadPackAsVoice(db: Database.Database, contentPackId: number): VoicePackIn | null {
  const row = db
    .prepare(
      `SELECT script_json, titles_json, description, tags_json, pinned_comment, social_post, copyright_warnings_json
       FROM content_packs WHERE id = ?`,
    )
    .get(contentPackId) as
    | {
        script_json: string;
        titles_json: string;
        description: string;
        tags_json: string;
        pinned_comment: string;
        social_post: string;
        copyright_warnings_json: string;
      }
    | undefined;
  if (!row) return null;
  const script = JSON.parse(row.script_json) as VoicePackIn;
  return {
    hook: script.hook,
    duration_sec: script.duration_sec,
    phrases: script.phrases ?? [],
    cta: script.cta ?? "",
    montage_notes: script.montage_notes ?? [],
    titles: JSON.parse(row.titles_json || "[]") as string[],
    description: row.description ?? "",
    tags: JSON.parse(row.tags_json || "[]") as string[],
    pinned_comment: row.pinned_comment ?? "",
    social_post: row.social_post ?? "",
    copyright: JSON.parse(row.copyright_warnings_json || '{"risk":"yellow","warnings":[]}') as VoicePackIn["copyright"],
  };
}

function saveVoicePack(db: Database.Database, contentPackId: number, pack: VoicePackIn, modelTag: string) {
  db.prepare(
    `UPDATE content_packs SET
      script_json = ?,
      titles_json = ?,
      description = ?,
      tags_json = ?,
      pinned_comment = ?,
      social_post = ?,
      copyright_warnings_json = ?,
      model_used = ?
     WHERE id = ?`,
  ).run(
    JSON.stringify({
      duration_sec: pack.duration_sec,
      hook: pack.hook,
      phrases: pack.phrases,
      cta: pack.cta,
      montage_notes: pack.montage_notes,
    }),
    JSON.stringify(pack.titles),
    pack.description,
    JSON.stringify(pack.tags),
    pack.pinned_comment,
    pack.social_post,
    JSON.stringify(pack.copyright),
    modelTag,
    contentPackId,
  );
}

function toLlmPack(pack: VoicePackIn): LlmPack {
  return {
    script: {
      duration_sec: pack.duration_sec,
      hook: pack.hook,
      phrases: pack.phrases,
      cta: pack.cta,
      montage_notes: pack.montage_notes,
    },
    titles: pack.titles,
    description: pack.description,
    tags: pack.tags,
    pinned_comment: pack.pinned_comment,
    social_post: pack.social_post,
    copyright: pack.copyright,
  };
}

/**
 * Сценарный отдел:
 * Research → Meat → Factcheck → Script → Voice-Editor → post-check → Telegram.
 */
export async function runScriptDesk(opts: {
  topicId: number;
  config?: AppConfig;
  db?: Database.Database;
  researchBudgetSec?: number;
  skipTelegram?: boolean;
  forceRegenerate?: boolean;
  revisionNote?: string;
}): Promise<ScriptDeskResult> {
  const config = opts.config ?? loadConfig();
  const db = opts.db ?? getDb();
  const log = getLogger("script-desk");
  const topicId = opts.topicId;
  const notify = async (msg: string) => {
    log.info({ topicId }, msg);
    if (opts.skipTelegram) return;
    await sendTelegramMessage(msg);
  };

  const topic = db.prepare(`SELECT * FROM topics WHERE id = ?`).get(topicId) as TopicRow | undefined;
  if (!topic) return { topicId, ok: false, reason: "topic_not_found" };
  if (topic.status !== "approved" && topic.status !== "produced") {
    return { topicId, ok: false, reason: `bad_status:${topic.status}` };
  }

  // Роутинг по content_kind (ось evergreen; news = старый путь)
  const { parseContentKind } = await import("../content-kind.js");
  const contentKind = parseContentKind(
    (topic as TopicRow & { content_kind?: string }).content_kind,
  );

  if (contentKind === "quiz") {
    await notify(`🧩 Викторина · тема #${topicId}\n${topic.title.slice(0, 120)}`);
    const { runQuizDesk, quizPackToScriptJson } = await import("./quiz-desk.js");
    let seed: Record<string, unknown> | undefined;
    try {
      const scores = topic.scores_json ? JSON.parse(topic.scores_json) : null;
      if (scores?.seed && typeof scores.seed === "object") seed = scores.seed;
    } catch {
      /* ignore */
    }
    const quiz = await runQuizDesk({
      topicId,
      topicTitle: topic.title,
      summary: topic.summary,
      seed,
      config,
    });
    if (!quiz.ok || !quiz.pack) {
      await notify(`⛔ Викторина: ${quiz.reason ?? "fail"}`);
      return { topicId, ok: false, reason: quiz.reason ?? "quiz_failed" };
    }
    const pack = quiz.pack;
    const scriptJson = quizPackToScriptJson(pack);
    const copyright = {
      risk: "green" as const,
      warnings: [pack.footage_risk_summary],
    };
    const info = db
      .prepare(
        `INSERT INTO content_packs
          (topic_id, script_json, titles_json, description, tags_json, pinned_comment, social_post, copyright_warnings_json, model_used, content_kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'quiz')`,
      )
      .run(
        topicId,
        JSON.stringify(scriptJson),
        JSON.stringify(pack.titles),
        pack.description,
        JSON.stringify(pack.tags),
        pack.pinned_comment,
        pack.social_post,
        JSON.stringify(copyright),
        config.llm.strong_model,
      );
    const contentPackId = Number(info.lastInsertRowid);
    db.prepare(`UPDATE topics SET status = 'produced', updated_at = datetime('now') WHERE id = ?`).run(
      topicId,
    );

    if (!opts.skipTelegram) {
      const text = [
        `🧩 Контент-пакет · викторина · тема #${topicId}`,
        `Хук: ${pack.hook}`,
        `Длительность: ~${pack.duration_sec}с`,
        `Копирайт: 🟢 ${pack.footage_risk_summary}`,
        `—— Подсказки ——`,
        ...pack.clues.map((c, i) => `${i + 1}. ${c}`),
        `Пауза: ${pack.reveal_pause_sec}с`,
        `Ответ: ${pack.answer_reveal_text}`,
        `Fun fact: ${pack.fun_fact}`,
        `CTA: ${pack.cta}`,
        `—— Заголовки ——`,
        ...pack.titles.map((t, i) => `${i + 1}. ${t}`),
      ].join("\n");
      for (const ch of chunkTelegram(text, 3900)) {
        await sendTelegramMessage(ch, { buttons: packFeedbackButtons(contentPackId) });
      }
    }

    return {
      topicId,
      ok: true,
      script: {
        contentPackId,
        topicId,
        copyrightRisk: "green",
        sentToTelegram: !opts.skipTelegram,
      } as ScriptWriterResult,
    };
  }

  if (contentKind === "edit") {
    await notify(`🎞️ Эдит · тема #${topicId} — desk ещё в скелете (после калибровки футажа)`);
    const { runEditDesk } = await import("./edit-desk.js");
    const edit = await runEditDesk({ topicId, topicTitle: topic.title });
    return { topicId, ok: false, reason: edit.reason ?? "edit_not_ready" };
  }

  await notify(
    [
      `🎬 Сценарный отдел · тема #${topicId}`,
      topic.title.slice(0, 120),
      "",
      "1) Type → 2) Research → 3) Meat → 4) Factcheck → 5) Script → 6) Voice → 7) Check",
    ].join("\n"),
  );

  const topicType = await classifyTopicType({
    config,
    title: topic.title,
    summary: topic.summary,
  });
  await notify(`🏷️ Тип темы: ${topicType}`);

  const research = await agentResearch({
    config,
    topic,
    seedUrls: seedUrls(db, topic),
    budgetSec: opts.researchBudgetSec ?? 270,
    topicType,
    onProgress: notify,
  });

  if (research.pages.length === 0 && research.hits.length === 0) {
    await notify(`⛔ Research пустой — сценарий не пишу. Нужен другой источник/тема.`);
    return { topicId, ok: false, reason: "no_web_results", research };
  }

  const meat = await agentMeat({
    config,
    db,
    topic,
    research,
    topicType,
    onProgress: notify,
  });

  if ((meat.facts?.length ?? 0) < 3) {
    await notify(
      `⛔ Мяса мало (${meat.facts?.length ?? 0} фактов) — не раздуваю пустышку. Тема в очередь на ручной добор.`,
    );
    return { topicId, ok: false, reason: "insufficient_meat", research, meat };
  }

  const factcheck = await agentFactCheck({
    config,
    topic,
    research,
    meat,
    onProgress: notify,
  });

  if (!factcheck.pass || factcheck.verified.length < 3) {
    await notify(
      `⛔ Factcheck FAIL (${factcheck.verified.length} verified). Сценарий не пишу.\n${factcheck.notes.slice(0, 300)}`,
    );
    return { topicId, ok: false, reason: "factcheck_fail", research, meat, factcheck };
  }

  await notify(
    `📝 Сценарист: главная новость + ${factcheck.verified.length} фактов мяса (~${config.script_writer.duration_sec_min}–${config.script_writer.duration_sec_max}с)…`,
  );

  const deskBrief = {
    main_event: meat.main_event,
    topic_title: topic.title,
    angle: meat.angle,
    hooks: meat.hooks,
    slots_filled: meat.slots_filled,
    topic_type: meat.topic_type,
    hero_names: meat.hero_names,
    speaker_names: meat.speaker_names,
    speaker_context: meat.speaker_context ?? null,
    big_source_quote: meat.big_source_quote ?? null,
    filler_ban: [
      ...(meat.filler_ban ?? []),
      "данных нет",
      "в источнике не уточняется",
      "пока не назвали",
      "обстоятельств не приводится",
      "это подтверждают сразу несколько изданий",
      "официального объяснения нет",
      "история остаётся без",
      "по мнению",
      "по версии",
      "выносит приговор",
    ],
    verified_facts: factcheck.verified,
    research_queries: research.queries,
    source_urls: research.pages.map((p) => p.url),
  };

  const revision = [
    opts.revisionNote?.trim(),
    "СТРУКТУРА ВЛАДЕЛЬЦА:",
    "1) Хук по паттерну типа темы (verdict: вес→интрига→удар; имя героя только в ударе).",
    "2) Блок 2 = контекст спикера/героя, НЕ эхо lead.",
    "3) Слоты ситуативны; пропуск норма; каждая мысль один раз.",
    "4) СМИ только allowlist. Имена: точность написания; полное имя героя ≤2× в озвучке.",
    "5) Голос разговорный. CTA: «залетайте в телегу».",
    "6) Без анонсных штампов («фраза, которая разгоняет», «ценность подкрепляет»).",
    `MAIN_EVENT: ${meat.main_event}`,
    `HERO: ${(meat.hero_names ?? []).join(", ") || "—"}`,
    `SPEAKER: ${(meat.speaker_names ?? []).join(", ") || "—"} ${meat.speaker_context ? `(${meat.speaker_context})` : ""}`,
    `topic_type: ${meat.topic_type}`,
    `Слоты: ${(meat.slots_filled ?? []).join(", ") || "—"}`,
  ]
    .filter(Boolean)
    .join("\n");

  // Script без Telegram — сначала голос-проход
  const script = await runScriptWriter({
    topicId,
    config,
    db,
    forceRegenerate: opts.forceRegenerate ?? true,
    revisionNote: revision,
    deskPayload: deskBrief,
    skipTelegram: true,
  });

  const loadedPack = loadPackAsVoice(db, script.contentPackId);
  if (!loadedPack) {
    return { topicId, ok: false, reason: "pack_missing", research, meat, factcheck, script };
  }
  let pack: VoicePackIn = loadedPack;

  const heroNames =
    meat.hero_names.length > 0
      ? meat.hero_names
      : extractProperNames(meat.main_event).slice(0, 4);
  const speakerNames = meat.speaker_names ?? [];
  const nameWhitelist = extractProperNames(
    meat.main_event,
    ...factcheck.verified.map((v) => `${v.claim} ${v.evidence ?? ""}`),
    ...heroNames,
    ...speakerNames,
  );

  const verifiedClaims = factcheck.verified.map((v) => v.claim);
  const maxRounds = 3;
  let prevFailCount = Number.POSITIVE_INFINITY;
  let bestPack = structuredClone(pack);
  let bestFailCount = Number.POSITIVE_INFINITY;
  let voicePassRound0 = false;
  let voiceRound0FailCodes: string[] = [];
  let voiceEditorRounds = 0;

  const runCheck = () =>
    runVoicePostCheck({
      hook: pack.hook,
      phrases: pack.phrases,
      duration_sec: pack.duration_sec,
      heroNames,
      speakerNames,
      nameWhitelist,
      topicType: meat.topic_type,
      cta: pack.cta,
      montageNotes: pack.montage_notes,
      durationMin: config.script_writer.duration_sec_min,
      durationMax: config.script_writer.duration_sec_max,
    });

  for (let round = 0; round <= maxRounds; round++) {
    const check = await runCheck();
    if (round === 0) {
      voicePassRound0 = check.ok;
      voiceRound0FailCodes = [...new Set(check.fails.map((f) => f.code))];
      const repeatN = check.fails.filter((f) => f.code === "block_repeat").length;
      log.info(
        {
          topicId,
          topicType: meat.topic_type,
          round0Ok: check.ok,
          failCodes: voiceRound0FailCodes,
          blockRepeatCount: repeatN,
          failDetails: check.fails.map((f) => `${f.code}: ${f.detail}`).slice(0, 12),
        },
        "voice-check round 0",
      );
    }
    if (check.copyrightBump) {
      const order = { green: 0, yellow: 1, red: 2 } as const;
      if (order[check.copyrightBump] > order[pack.copyright.risk]) {
        pack.copyright = {
          ...pack.copyright,
          risk: check.copyrightBump,
          warnings: [
            ...pack.copyright.warnings,
            "Авто: маркеры нарезки/хайлайта в тексте или montage_notes",
          ],
        };
      }
    }

    // Запоминаем лучший пакет (минимум фейлов)
    if (check.fails.length < bestFailCount) {
      bestFailCount = check.fails.length;
      bestPack = structuredClone(pack);
    }

    if (check.ok) {
      await notify(`✅ Voice-check PASS (круг ${round})`);
      break;
    }

    const repeatDetails = check.fails
      .filter((f) => f.code === "block_repeat")
      .map((f) => f.detail)
      .slice(0, 3);
    await notify(
      [
        `⚠️ Voice-check FAIL (${check.fails.length}): ${[...new Set(check.fails.map((f) => f.code))].join(", ")}`,
        ...(repeatDetails.length
          ? [`   repeat: ${repeatDetails.join(" | ").slice(0, 280)}`]
          : []),
      ].join("\n"),
    );

    // Стоп, если фейлы не падают — не крутим вхолостую
    if (check.fails.length >= prevFailCount && round > 0) {
      await notify(
        `⏹ Фейлы не падают (${prevFailCount}→${check.fails.length}) — стоп, откат к лучшему пакету.`,
      );
      pack = bestPack;
      break;
    }
    prevFailCount = check.fails.length;
    if (round === maxRounds) {
      pack = bestPack;
      break;
    }

    voiceEditorRounds += 1;
    const beforeEdit = structuredClone(pack);
    const edited = await agentVoiceEditor({
      config,
      db,
      pack,
      mainEvent: meat.main_event,
      topicType: meat.topic_type,
      heroNames,
      speakerNames,
      verifiedClaims,
      fails: check.fails,
      onProgress: notify,
    });
    if (!edited.rewrote) {
      await notify("⚠️ Voice-editor споткнулся (rewrote=false) — откат круга.");
      pack = beforeEdit;
      break;
    }

    // Сравнить: если стало хуже — откат
    const afterCheck = await runVoicePostCheck({
      hook: edited.pack.hook,
      phrases: edited.pack.phrases,
      duration_sec: edited.pack.duration_sec,
      heroNames,
      speakerNames,
      nameWhitelist,
      topicType: meat.topic_type,
      cta: edited.pack.cta,
      montageNotes: edited.pack.montage_notes,
      durationMin: config.script_writer.duration_sec_min,
      durationMax: config.script_writer.duration_sec_max,
    });
    if (afterCheck.fails.length > check.fails.length) {
      await notify(
        `↩️ После правки хуже (${check.fails.length}→${afterCheck.fails.length}) — откат круга.`,
      );
      pack = beforeEdit;
      break;
    }
    pack = edited.pack;
    saveVoicePack(db, script.contentPackId, pack, "openclaw/voice-editor");
  }

  // Финальный сейв
  saveVoicePack(db, script.contentPackId, pack, "openclaw/voice-editor");

  let sentToTelegram = false;
  if (!opts.skipTelegram) {
    const text = formatPackMessage(topicId, toLlmPack(pack), "openclaw/voice-editor");
    const chunks = chunkTelegram(text, 3900);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const r = await sendTelegramMessage(chunks[i]!, {
        buttons: isLast ? packFeedbackButtons(script.contentPackId) : undefined,
      });
      if (r.ok) sentToTelegram = true;
    }
  }

  // Разведчик футажа — карточка со ссылками и 🟢/🟡/🔴 (без скачивания)
  if (config.footage_scout?.enabled !== false) {
    try {
      await notify(`🎬 Ищу футаж-кандидаты…`);
      const { runFootageScout } = await import("../footage-scout/index.js");
      const { extractTeamsFromText } = await import("../footage-scout/queries.js");
      // Только якоря сюжета — не полный сценарий (там «с Реалом» из биографии ≠ клуб ролика)
      const teamHints = extractTeamsFromText(
        meat.main_event,
        topic.title,
        meat.angle ?? "",
      );
      const footage = await runFootageScout({
        input: {
          topicId,
          contentPackId: script.contentPackId,
          topicType: meat.topic_type,
          mainEvent: meat.main_event,
          heroNames,
          speakerNames,
          topicTitle: topic.title,
          teams: teamHints,
          scriptHint: [pack.hook, ...pack.phrases.map((p) => p.text)].join(" ").slice(0, 500),
        },
        config,
        db,
        skipTelegram: opts.skipTelegram,
      });
      await notify(
        footage.candidates.length
          ? `🎬 Футаж: ${footage.candidates.length} кандидатов (🟢${footage.candidates.filter((c) => c.risk === "green").length} 🟡${footage.candidates.filter((c) => c.risk === "yellow").length} 🔴${footage.candidates.filter((c) => c.risk === "red").length})`
          : `🎬 Футаж: кандидатов не нашли`,
      );
    } catch (err) {
      log.warn({ err, topicId }, "footage scout failed");
      await notify(`⚠️ Футаж-разведка споткнулась — пакет уже готов`);
    }
  }

  const finalCheck = await runVoicePostCheck({
    hook: pack.hook,
    phrases: pack.phrases,
    duration_sec: pack.duration_sec,
    heroNames,
    speakerNames,
    nameWhitelist,
    topicType: meat.topic_type,
    cta: pack.cta,
    montageNotes: pack.montage_notes,
    durationMin: config.script_writer.duration_sec_min,
    durationMax: config.script_writer.duration_sec_max,
  });
  if (finalCheck.copyrightBump) {
    const order = { green: 0, yellow: 1, red: 2 } as const;
    if (order[finalCheck.copyrightBump] > order[pack.copyright.risk]) {
      pack.copyright = {
        ...pack.copyright,
        risk: finalCheck.copyrightBump,
        warnings: [
          ...pack.copyright.warnings,
          "Авто: маркеры нарезки/хайлайта в тексте или montage_notes",
        ],
      };
      saveVoicePack(db, script.contentPackId, pack, "openclaw/voice-editor");
    }
  }

  log.info(
    {
      topicId,
      facts: factcheck.verified.length,
      pages: research.pages.length,
      pack: script.contentPackId,
      voiceOk: finalCheck.ok,
      voiceFails: finalCheck.fails.map((f) => f.code),
      voicePassRound0,
      voiceRound0FailCodes,
      voiceEditorRounds,
    },
    "script desk done",
  );

  await notify(
    finalCheck.ok
      ? `✅ Отдел закрыл тему #${topicId} → pack #${script.contentPackId}`
      : `⚠️ Тема #${topicId} → pack #${script.contentPackId} (voice-check ещё с фейлами: ${finalCheck.fails.map((f) => f.code).join(", ")})`,
  );

  return {
    topicId,
    ok: true,
    research,
    meat,
    factcheck,
    script: { ...script, sentToTelegram },
    voiceFails: finalCheck.ok ? undefined : finalCheck.fails,
    voicePassRound0,
    voiceRound0FailCodes,
    voiceEditorRounds,
  };
}
