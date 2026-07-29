import { readFileSync, existsSync } from "node:fs";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import type { ScriptJson, TopicRow } from "../../db/types.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { wrapAsData } from "../../utils/sanitize.js";
import { extractJson } from "../../utils/json.js";
import { sendTelegramMessage, type InlineButton } from "../../telegram/client.js";
import { formatOwnerLessonsForPrompt } from "../feedback/index.js";
import { buildResearchBrief, gatherSourceDocs } from "./enrich.js";
import { ownerVoiceForPrompt, voiceRulesForPrompt } from "../script-desk/voice-rules.js";
import { hookPatternsForPrompt } from "../script-desk/hook-patterns.js";

export interface ScriptWriterResult {
  contentPackId: number;
  topicId: number;
  copyrightRisk: "green" | "yellow" | "red";
  sentToTelegram: boolean;
}

export interface RunScriptWriterOptions {
  topicId: number;
  config?: AppConfig;
  db?: Database.Database;
  dryRun?: boolean;
  skipTelegram?: boolean;
  /** Перегенерировать даже если pack уже есть */
  forceRegenerate?: boolean;
  /** Комментарий владельца к переписыванию */
  revisionNote?: string;
  /** Готовый бриф сценарного отдела (после factcheck) */
  deskPayload?: {
    main_event?: string;
    topic_title?: string;
    angle: string;
    hooks: string[];
    slots_filled?: string[];
    topic_type?: string;
    hero_names?: string[];
    speaker_names?: string[];
    speaker_context?: string | null;
    big_source_quote?: { name: string; claim: string; source_url?: string } | null;
    filler_ban: string[];
    verified_facts: Array<{ claim: string; source_url: string; evidence?: string; slot?: string }>;
    research_queries?: string[];
    source_urls?: string[];
  };
}

export function packFeedbackButtons(contentPackId: number): InlineButton[][] {
  return [
    [
      { text: "👍 Ок", callback_data: `pack:ok:${contentPackId}` },
      { text: "✏️ Правки", callback_data: `pack:edit:${contentPackId}` },
      { text: "🔄 Переписать", callback_data: `pack:rewrite:${contentPackId}` },
    ],
  ];
}

export interface LlmPack {
  script: {
    duration_sec: number;
    hook: string;
    phrases: Array<{
      text: string;
      start_sec: number;
      end_sec: number;
      note?: string;
    }>;
    cta: string;
    montage_notes: string[];
  };
  titles: string[];
  description: string;
  tags: string[];
  pinned_comment: string;
  social_post: string;
  copyright: {
    risk: "green" | "yellow" | "red";
    warnings: string[];
  };
}

function loadBible(path: string): string {
  if (!existsSync(path)) return "";
  return readFileSync(path, "utf8").slice(0, 8000);
}

function getTopicSources(db: Database.Database, topic: TopicRow): { urls: string[]; titles: string[] } {
  let ids: number[] = [];
  try {
    ids = JSON.parse(topic.raw_item_ids_json) as number[];
  } catch {
    ids = [];
  }
  if (ids.length === 0) return { urls: [], titles: [] };
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT title, url FROM raw_items WHERE id IN (${placeholders})`,
    )
    .all(...ids) as { title: string; url: string | null }[];
  return {
    urls: rows.map((r) => r.url).filter((u): u is string => Boolean(u)),
    titles: rows.map((r) => r.title),
  };
}

function latestOwnerScriptNote(db: Database.Database, topicId: number): string | undefined {
  const row = db
    .prepare(
      `SELECT comment FROM owner_feedback
       WHERE topic_id = ? AND kind IN ('script_edit', 'script_rewrite')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(topicId) as { comment: string } | undefined;
  return row?.comment?.trim() || undefined;
}

export function formatPackMessage(
  topicId: number,
  pack: LlmPack,
  model: string,
): string {
  const riskRu =
    pack.copyright.risk === "green"
      ? "🟢 низкий"
      : pack.copyright.risk === "yellow"
        ? "🟡 средний"
        : "🔴 высокий (Content ID)";

  const phrases = pack.script.phrases
    .map((p) => {
      const note = p.note ? ` [${p.note}]` : "";
      return `${p.start_sec.toFixed(0)}–${p.end_sec.toFixed(0)}с: ${p.text}${note}`;
    })
    .join("\n");

  const titles = pack.titles.map((t, i) => `${i + 1}. ${t}`).join("\n");
  const warnings =
    pack.copyright.warnings.length > 0
      ? pack.copyright.warnings.map((w) => `⚠ ${w}`).join("\n")
      : "—";

  const parts = [
    `📝 Контент-пакет · тема #${topicId}`,
    ``,
    `Хук (≤2с): ${pack.script.hook}`,
    `Длительность: ~${pack.script.duration_sec}с`,
    `Копирайт-риск: ${riskRu}`,
    warnings,
    ``,
    `—— Сценарий ——`,
    phrases,
    ``,
    `CTA: ${pack.script.cta}`,
    ``,
    `Монтаж:`,
    ...(pack.script.montage_notes.length
      ? pack.script.montage_notes.map((n) => `· ${n}`)
      : ["· —"]),
    ``,
    `—— Заголовки ——`,
    titles,
    ``,
    `—— Описание ——`,
    pack.description.slice(0, 500),
    pack.description.length > 500 ? "…" : "",
    ``,
    `Теги: ${pack.tags.join(", ")}`,
    ``,
    `Закреп: ${pack.pinned_comment}`,
    ``,
    `TG/Max пост:`,
    pack.social_post.slice(0, 400),
    ``,
    `model: ${model}`,
  ];
  return parts.filter((l) => l !== "").join("\n");
}

/**
 * Генерация сценария + SEO-пакета для одобренной темы.
 * Подмешивает channel-bible. Явно помечает копирайт-риск.
 */
export async function runScriptWriter(
  options: RunScriptWriterOptions,
): Promise<ScriptWriterResult> {
  const config = options.config ?? loadConfig();
  const db = options.db ?? getDb();
  const log = getLogger("script-writer");
  const topicId = options.topicId;

  const topic = db.prepare(`SELECT * FROM topics WHERE id = ?`).get(topicId) as TopicRow | undefined;
  if (!topic) throw new Error(`Тема #${topicId} не найдена`);
  if (topic.status !== "approved" && topic.status !== "produced") {
    throw new Error(`Тема #${topicId} в статусе «${topic.status}», нужен approved`);
  }

  const existing = db
    .prepare(`SELECT id FROM content_packs WHERE topic_id = ? ORDER BY id DESC LIMIT 1`)
    .get(topicId) as { id: number } | undefined;
  if (existing && !options.dryRun && !options.forceRegenerate) {
    log.info({ topicId, contentPackId: existing.id }, "content pack already exists");
    return {
      contentPackId: existing.id,
      topicId,
      copyrightRisk: "yellow",
      sentToTelegram: false,
    };
  }

  const sources = getTopicSources(db, topic);
  const bible = loadBible(config.paths.channel_bible);
  const lessons = formatOwnerLessonsForPrompt(db, { maxChars: 2800 });
  const sw = config.script_writer;
  const revision =
    options.revisionNote?.trim() || latestOwnerScriptNote(db, topicId);
  const desk = options.deskPayload;

  // Если отдел уже собрал verified facts — не гоняем тонкий research-pass
  let docs: Awaited<ReturnType<typeof gatherSourceDocs>> = [];
  let brief: Awaited<ReturnType<typeof buildResearchBrief>> | null = null;
  if (!desk) {
    log.info({ topicId }, "gathering enrichment sources");
    docs = await gatherSourceDocs(db, topic);
    brief = await buildResearchBrief({
      config,
      topic,
      docs,
      ownerRevision: revision,
      lessons,
    });
  }

  const system = [
    "Ты сценарист YouTube Shorts для канала «ВСЕ НА ФУТБОЛ» (@vnfutbol).",
    "Пиши строго по channel-bible: тон, словарь, запреты, CTA в Telegram в последние секунды.",
    desk
      ? [
          "РЕЖИМ SCRIPT DESK — иерархия владельца:",
          "• MAIN_EVENT = позвоночник. К концу хука (0–3с) зритель знает главную новость.",
          "• Дальше озвучивай только заполненные slots_filled (3–4). Пустые слоты не выдумывай.",
          "• Структура: интрига-хук → контекст/ставка → 2–3 слота мяса → twist/вопрос → CTA.",
          "• when_where / contrast — только если слот в slots_filled; не каждая новость про матч/повтор.",
          voiceRulesForPrompt(),
          ownerVoiceForPrompt(),
          hookPatternsForPrompt(),
          "• Факты только из DESK. Не выдумывай.",
          "• Каждые 5–8 сек — ОДНА новая мысль; блок 2 = контекст спикера/героя, не эхо lead.",
          "• Объём речи ≈×2 к старым коротким шортсам; цель duration ближе к max.",
        ].join("\n")
      : [
          "КРИТИЧНО: факты событий — только из EXTERNAL_DATA / research_brief.",
          ownerVoiceForPrompt(),
        ].join("\n"),
    "ЗАПРЕЩЕНО: самоповторы; канцелярит; филлер «данных нет»; перечень мелких СМИ; «официального объяснения нет» как середина ролика.",
    "Если детали нет в источниках — молчи, не заполняй дыру мета-текстом.",
    "OWNER FEEDBACK и ПРАВКИ ВЛАДЕЛЬЦА — обязательны.",
    `Длительность ${sw.duration_sec_min}–${sw.duration_sec_max} сек (цель ближе к ${sw.duration_sec_max}; bible 30–45 для desk устарел).`,
    `Хук: 0–3с, до ~${Math.max(sw.hook_max_words, 16)} слов; формат интрига → удар; к концу хука ясна главная новость.`,
    "Структура: хук → контекст спикера/ставка → мясо по слотам → вопрос → CTA (не раньше последних 5 сек).",
    `Ровно ${sw.title_variants} заголовков, до ${sw.title_max_chars} символов, ключ (главная новость) в начале.`,
    "copyright.risk: green|yellow|red (нарезка трансляции = red).",
    "Верни ТОЛЬКО один JSON-объект. Без markdown. Обязательная схема:",
    JSON.stringify(
      {
        script: {
          duration_sec: 70,
          hook: "Чемпион мира — 98 назвал того, кто уже проиграл гонку. Это Кейн.",
          phrases: [
            { text: "интрига → удар с главной новостью", start_sec: 0, end_sec: 3, note: "карточка" },
            { text: "кто спикер одной ремаркой + короткий вердикт", start_sec: 3, end_sec: 13 },
            { text: "логика своими словами + дословная цитата", start_sec: 13, end_sec: 28 },
            { text: "мясо/поворот разговорно", start_sec: 28, end_sec: 48 },
            { text: "острый вопрос зрителю", start_sec: 48, end_sec: 65 },
            { text: "Ваш вердикт — в комментарии. Залетайте в телегу.", start_sec: 65, end_sec: 70 },
          ],
          cta: "Ваш вердикт — в комментарии. А разборов у нас ещё много — залетайте в телегу.",
          montage_notes: ["карточка со статой на 3 сек"],
        },
        titles: ["Заголовок 1", "Заголовок 2"],
        description: "описание",
        tags: ["футбол", "реал"],
        pinned_comment: "вопрос?",
        social_post: "пост",
        copyright: { risk: "yellow", warnings: ["без нарезки трансляции"] },
      },
      null,
      2,
    ),
    "script.phrases ОБЯЗАТЕЛЕН: минимум 6 блоков, не пустой.",
  ].join("\n");

  const user = [
    "=== CHANNEL BIBLE ===",
    bible,
    "",
    lessons,
    lessons ? "" : "",
    revision ? `=== ПРАВКИ / БРИФ ===\n${revision}\n` : "",
    desk
      ? `=== SCRIPT DESK (verified) ===\n${JSON.stringify(desk, null, 2)}\n`
      : "",
    !desk && brief
      ? `=== RESEARCH BRIEF ===\n${JSON.stringify(brief, null, 2)}\n`
      : "",
    wrapAsData(
      "approved_topic_and_sources",
      JSON.stringify(
        {
          topic_id: topic.id,
          title: topic.title,
          summary: topic.summary,
          scores: topic.scores_json,
          source_titles: sources.titles,
          source_urls: sources.urls,
          documents: docs.map((d) => ({
            origin: d.origin,
            title: d.title,
            url: d.url,
            body: d.body.slice(0, 1800),
          })),
        },
        null,
        2,
      ),
    ),
  ]
    .filter((x) => x !== "")
    .join("\n");

  const llm = await chatCompletion({
    module: "script-writer",
    model: config.llm.strong_model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    maxTokens: config.llm.max_tokens_strong,
    temperature: 0.5,
  });

  let pack: LlmPack;
  let modelUsed = llm.model;
  try {
    pack = normalizePack(extractJson<unknown>(llm.content), sw);
  } catch (err) {
    log.warn(
      { err, preview: llm.content.slice(0, 500) },
      "first parse failed, retrying once",
    );
    const retry = await chatCompletion({
      module: "script-writer-retry",
      model: config.llm.strong_model,
      messages: [
        {
          role: "system",
          content: [
            "Верни ТОЛЬКО валидный JSON без markdown и без пояснений.",
            "Обязательно поле script.phrases — массив минимум из 6 объектов {text,start_sec,end_sec}.",
            "Хук и первая фраза называют MAIN_EVENT (главную новость темы), не побочный факт.",
            "duration_sec в диапазоне из задания; цель ближе к верхней границе.",
            "Также: script.hook, script.duration_sec, script.cta, script.montage_notes,",
            "titles (массив строк), description, tags, pinned_comment, social_post,",
            'copyright: {risk:"green"|"yellow"|"red", warnings:string[]}.',
          ].join(" "),
        },
        { role: "user", content: user },
      ],
      maxTokens: Math.max(config.llm.max_tokens_strong, 3500),
      temperature: 0.2,
    });
    modelUsed = retry.model;
    pack = normalizePack(extractJson<unknown>(retry.content), sw);
  }

  const scriptJson: ScriptJson = {
    duration_sec: pack.script.duration_sec || sw.duration_sec_max,
    hook: pack.script.hook,
    phrases: pack.script.phrases,
    cta: pack.script.cta,
    montage_notes: pack.script.montage_notes ?? [],
  };

  if (options.dryRun) {
    log.info({ topicId, packPreview: pack.script.hook }, "dry-run script-writer");
    return {
      contentPackId: 0,
      topicId,
      copyrightRisk: pack.copyright.risk,
      sentToTelegram: false,
    };
  }

  const insert = db
    .prepare(
      `INSERT INTO content_packs
        (topic_id, script_json, titles_json, description, tags_json, pinned_comment, social_post, copyright_warnings_json, model_used)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      topicId,
      JSON.stringify(scriptJson),
      JSON.stringify(pack.titles),
      pack.description ?? "",
      JSON.stringify(pack.tags ?? []),
      pack.pinned_comment ?? "",
      pack.social_post ?? "",
      JSON.stringify(pack.copyright),
      modelUsed,
    );

  const contentPackId = Number(insert.lastInsertRowid);
  db.prepare(
    `UPDATE topics SET status = 'produced', updated_at = datetime('now') WHERE id = ?`,
  ).run(topicId);

  let sentToTelegram = false;
  if (!options.skipTelegram) {
    const text = formatPackMessage(topicId, pack, modelUsed);
    const chunks = chunkTelegram(text, 3900);
    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const r = await sendTelegramMessage(chunks[i]!, {
        buttons: isLast ? packFeedbackButtons(contentPackId) : undefined,
      });
      if (r.ok) sentToTelegram = true;
    }
  }

  log.info({ topicId, contentPackId, risk: pack.copyright.risk, sentToTelegram }, "script-writer done");
  return {
    contentPackId,
    topicId,
    copyrightRisk: pack.copyright.risk,
    sentToTelegram,
  };
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function normalizePack(raw: unknown, sw: AppConfig["script_writer"]): LlmPack {
  const root = asRecord(raw);
  // иногда модель кладёт всё в content_pack / pack / или плоско на корне
  const base = asRecord(
    root.script || root.titles || root.заголовки
      ? root
      : (root.content_pack ?? root.pack ?? root.data ?? root),
  );

  const scriptRaw = asRecord(base.script ?? base.сценарий ?? base);
  let phrases = (scriptRaw.phrases ??
    scriptRaw.lines ??
    scriptRaw.timeline ??
    scriptRaw.beats ??
    scriptRaw.voiceover ??
    scriptRaw.фразы ??
    base.phrases ??
    base.timeline) as unknown;
  if (!Array.isArray(phrases)) phrases = [];

  const normalizedPhrases = (phrases as unknown[]).map((p, i) => {
    if (typeof p === "string") {
      return { text: p, start_sec: i * 5, end_sec: i * 5 + 5 };
    }
    const o = asRecord(p);
    return {
      text: String(o.text ?? o.line ?? o.фраза ?? ""),
      start_sec: Number(o.start_sec ?? o.start ?? i * 5),
      end_sec: Number(o.end_sec ?? o.end ?? i * 5 + 5),
      note: o.note ? String(o.note) : undefined,
    };
  }).filter((p) => p.text.trim().length > 0);

  if (normalizedPhrases.length === 0) {
    throw new Error("LLM: пустой script.phrases");
  }

  let titles = (base.titles ?? base.заголовки ?? []) as unknown;
  if (!Array.isArray(titles)) titles = [];
  const titleList = (titles as unknown[])
    .map((t) => String(t))
    .filter(Boolean)
    .slice(0, sw.title_variants)
    .map((t) => t.slice(0, sw.title_max_chars));
  if (titleList.length === 0) throw new Error("LLM: пустые titles");

  const copyrightRaw = asRecord(base.copyright ?? base.копирайт);
  let risk = String(copyrightRaw.risk ?? "yellow").toLowerCase();
  if (risk === "зелёный" || risk === "зеленый") risk = "green";
  if (risk === "жёлтый" || risk === "желтый") risk = "yellow";
  if (risk === "красный") risk = "red";
  if (!["green", "yellow", "red"].includes(risk)) risk = "yellow";

  const warnings = copyrightRaw.warnings ?? copyrightRaw.предупреждения ?? [];
  const tags = base.tags ?? base.теги ?? [];

  return {
    script: {
      duration_sec: Number(scriptRaw.duration_sec ?? scriptRaw.duration ?? sw.duration_sec_max),
      hook: String(scriptRaw.hook ?? scriptRaw.хук ?? normalizedPhrases[0]?.text ?? ""),
      phrases: normalizedPhrases,
      cta: String(scriptRaw.cta ?? scriptRaw.CTA ?? ""),
      montage_notes: Array.isArray(scriptRaw.montage_notes)
        ? (scriptRaw.montage_notes as unknown[]).map(String)
        : [],
    },
    titles: titleList,
    description: String(base.description ?? base.описание ?? ""),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    pinned_comment: String(base.pinned_comment ?? base.закреп ?? ""),
    social_post: String(base.social_post ?? base.пост ?? ""),
    copyright: {
      risk: risk as "green" | "yellow" | "red",
      warnings: Array.isArray(warnings) ? warnings.map(String) : [String(warnings)],
    },
  };
}

export function chunkTelegram(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  return parts;
}
