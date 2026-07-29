import type Database from "better-sqlite3";
import type { AppConfig } from "../../config.js";
import type { TopicRow } from "../../db/types.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import { wrapAsData } from "../../utils/sanitize.js";
import { formatOwnerLessonsForPrompt } from "../feedback/index.js";
import type { FetchedPage, SearchHit } from "./search.js";
import { searchAndFetch } from "./search.js";
import { MEAT_SLOT_IDS, voiceRulesForPrompt } from "./voice-rules.js";
import {
  funnelHintsForType,
  SLOTS_BY_TYPE,
  TOPIC_TYPES,
  topicTypeForPrompt,
  type TopicType,
} from "./topic-type.js";

export interface DeskFact {
  claim: string;
  source_url: string;
  evidence?: string;
  /** Ситуативный слот мяса, если применимо */
  slot?: string;
}

export interface ResearchBundle {
  queries: string[];
  hits: SearchHit[];
  pages: FetchedPage[];
  notes: string;
  elapsed_ms: number;
}

export interface MeatPack {
  topic_type: TopicType;
  /** Главная новость ролика (= тема), одной фразой — не «доп.факт» */
  main_event: string;
  angle: string;
  /** Имена главного героя новости (дословно) */
  hero_names: string[];
  /** Спикер/авторитет, если есть вердикт; иначе [] */
  speaker_names: string[];
  /** Одна ремарка кто такой спикер (ЧМ-98, Арсенал…) */
  speaker_context?: string;
  /** Хуки, которые ЯВНО называют main_event (кто/что случилось сейчас) */
  hooks: string[];
  /** Мясо: причины, цитаты, прошлое, последствия — не замена главной темы */
  facts: DeskFact[];
  /** Какие слоты реально наполнены (3–4), без выдумок */
  slots_filled: string[];
  /** Цитата/инсайд от крупного СМИ (allowlist), если есть */
  big_source_quote?: { name: string; claim: string; source_url?: string };
  discarded: string[];
  filler_ban: string[];
}

export interface FactCheckReport {
  pass: boolean;
  verified: DeskFact[];
  rejected: Array<{ claim: string; reason: string }>;
  notes: string;
}

type ProgressFn = (msg: string) => Promise<void>;

async function llmJson<T>(opts: {
  module: string;
  config: AppConfig;
  strong?: boolean;
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}): Promise<T> {
  const res = await chatCompletion({
    module: opts.module,
    model: opts.strong ? opts.config.llm.strong_model : opts.config.llm.filter_model,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    maxTokens: opts.maxTokens ?? (opts.strong ? 2500 : 1200),
    temperature: opts.temperature ?? (opts.strong ? 0.15 : 0.2),
  });
  return extractJson<T>(res.content);
}

function heuristicTopicType(title: string, summary?: string | null): TopicType {
  const raw = `${title} ${summary ?? ""}`.toLowerCase();
  if (/сказал|заявил|считает|о\s+\S+:|интервью|вердикт|«.*»/.test(raw) && /пет|тренер|роман|орнштейн|пети/i.test(raw))
    return "verdict";
  if (/сказал|заявил|считает|вердикт|цитат/.test(raw)) return "verdict";
  if (/трансфер|переход|млн|€|\$|контракт|отступн|зарплат/.test(raw)) return "transfer";
  if (/вар|судь|пенальти|фол|скандал|дисквалиф/.test(raw)) return "scandal";
  if (/xG|статистик|рекорд|голов|голевая|цифр/.test(raw)) return "number";
  if (/схем|тактик|пресс|разбор\s+игры|формаци/.test(raw)) return "tactical";
  return "event";
}

/** Дешёвая классификация типа темы (единая точка для воронки/хука/слотов). */
export async function classifyTopicType(opts: {
  config: AppConfig;
  title: string;
  summary?: string | null;
}): Promise<TopicType> {
  const fallback = heuristicTopicType(opts.title, opts.summary);
  try {
    const res = await llmJson<{ topic_type: string }>({
      module: "desk-topic-type",
      config: opts.config,
      system: [
        'Верни ТОЛЬКО JSON: {"topic_type":"..."}',
        topicTypeForPrompt(),
      ].join("\n"),
      user: wrapAsData(
        "topic",
        JSON.stringify({ title: opts.title, summary: opts.summary ?? "" }),
      ),
      maxTokens: 80,
    });
    const t = String(res.topic_type ?? "").toLowerCase().trim();
    if ((TOPIC_TYPES as readonly string[]).includes(t)) return t as TopicType;
  } catch {
    /* fallback */
  }
  return fallback;
}

/** Воронка поиска: по типу темы, общее → частное. */
export function buildSearchFunnel(
  title: string,
  summary?: string | null,
  topicType: TopicType = "event",
): string[] {
  const typed = funnelHintsForType(topicType, title);
  // Лёгкое уточнение для event+пропуск (legacy Messi-кейс)
  if (topicType === "event") {
    const raw = `${title} ${summary ?? ""}`;
    if (/исключ|не буд|пропуст|вычерк/i.test(raw)) {
      const hero =
        raw.match(/(месси|рональдо|мбаппе|холанд|кейн|messi|kane)/i)?.[1] ??
        title.split(/\s+/).slice(0, 2).join(" ");
      typed.splice(1, 0, `${hero} не будет`, `почему ${hero} не будет`);
    }
  }
  const seen = new Set<string>();
  return typed
    .map((q) => q.replace(/\s+/g, " ").trim())
    .filter((q) => {
      if (q.length < 6) return false;
      const k = q.toLowerCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 7);
}

/** Агент 1: исследователь — запросы + DDG + страницы. */
export async function agentResearch(opts: {
  config: AppConfig;
  topic: TopicRow;
  seedUrls: string[];
  budgetSec?: number;
  topicType?: TopicType;
  onProgress?: ProgressFn;
}): Promise<ResearchBundle> {
  const log = getLogger("desk-research");
  const budgetSec = opts.budgetSec ?? 270;
  const topicType = opts.topicType ?? "event";
  const started = Date.now();
  await opts.onProgress?.(
    `🔍 Исследователь [${topicType}]: ищу по «${opts.topic.title.slice(0, 70)}» (~${Math.round(budgetSec / 60)} мин)…`,
  );

  // Базовая воронка по типу темы. LLM уточняет, не раздувает.
  const baseFunnel = buildSearchFunnel(opts.topic.title, opts.topic.summary, topicType);
  let queries: string[] = [...baseFunnel];
  try {
    const planned = await llmJson<{ queries: string[] }>({
      module: "desk-research-plan",
      config: opts.config,
      system: [
        "Ты исследователь. Строишь поисковую ВОРОНКУ: от общего к частному.",
        `Тип темы: ${topicType}. Под него строй запросы.`,
        'Верни ТОЛЬКО JSON: {"queries": string[5..7]}',
        "Короткие фразы 3–8 слов. Сначала широко, потом почему/официально/цитата.",
        "1–2 запроса на английском. Без канцелярских простыней.",
      ].join("\n"),
      user: wrapAsData(
        "topic",
        JSON.stringify({
          title: opts.topic.title,
          summary: opts.topic.summary,
          topic_type: topicType,
          seed_funnel: baseFunnel,
        }),
      ),
      maxTokens: 450,
    });
    const fromLlm = (planned.queries ?? [])
      .map((q) => String(q).trim())
      .filter((q) => q.length >= 8 && q.length <= 90 && q.split(/\s+/).length <= 12);
    if (fromLlm.length >= 4) queries = fromLlm.slice(0, 7);
  } catch (err) {
    log.warn({ err }, "query plan failed — using funnel");
  }

  const seenQ = new Set<string>();
  queries = queries.filter((q) => {
    const k = q.toLowerCase();
    if (seenQ.has(k)) return false;
    seenQ.add(k);
    return true;
  });

  await opts.onProgress?.(
    `🔍 Воронка (${queries.length}): ${queries.join(" → ").slice(0, 320)}`,
  );

  const { hits, pages } = await searchAndFetch({
    queries,
    maxHitsPerQuery: 5,
    maxPages: 8,
    deadlineMs: Math.max(60_000, budgetSec * 1000 - 45_000),
    seedUrls: opts.seedUrls,
  });

  const corpus = [
    pages
      .map((p, i) => `[#${i + 1}] ${p.title}\nURL: ${p.url}\n${p.text.slice(0, 4500)}`)
      .join("\n\n---\n\n"),
    "",
    "=== SEARCH SNIPPETS ===",
    hits
      .slice(0, 15)
      .map((h) => `- ${h.title}\n  ${h.url}\n  ${h.snippet}`)
      .join("\n"),
  ]
    .join("\n")
    .slice(0, 22_000);

  let notes = "";
  try {
    const dump = await llmJson<{ research_notes: string }>({
      module: "desk-research-notes",
      config: opts.config,
      strong: true,
      system: [
        "Собери research notes ТОЛЬКО по переданным источникам.",
        'Верни JSON {"research_notes":"markdown"}.',
        "Факты с URL из корпуса, цитаты, версии причин. Не выдумывай и не подмешивай знания модели.",
        "Если детали нет в корпусе — напиши, что в источниках этого нет.",
      ].join("\n"),
      user: [
        `Тема: ${opts.topic.title}`,
        `Summary: ${opts.topic.summary}`,
        "",
        wrapAsData("web_corpus", corpus || JSON.stringify({ hits }, null, 2)),
      ].join("\n"),
      maxTokens: 2200,
    });
    notes = dump.research_notes ?? "";
  } catch (err) {
    log.warn({ err }, "notes failed");
    notes = [
      ...pages.map((p) => `- ${p.title} (${p.url}): ${p.text.slice(0, 350)}`),
      ...hits.slice(0, 10).map((h) => `- ${h.title} (${h.url}): ${h.snippet}`),
    ].join("\n");
  }

  const elapsed_ms = Date.now() - started;
  await opts.onProgress?.(
    `🔍 Готово: ${hits.length} выдач · ${pages.length} страниц · ${Math.round(elapsed_ms / 1000)}с`,
  );
  return { queries, hits, pages, notes, elapsed_ms };
}

/** Агент 2: редактор — мясо. */
export async function agentMeat(opts: {
  config: AppConfig;
  db: Database.Database;
  topic: TopicRow;
  research: ResearchBundle;
  topicType?: TopicType;
  onProgress?: ProgressFn;
}): Promise<MeatPack> {
  await opts.onProgress?.("✂️ Редактор: отбираю мясо…");
  const lessons = formatOwnerLessonsForPrompt(opts.db, { maxChars: 1800 });
  const topicType = opts.topicType ?? "event";
  const preferredSlots = SLOTS_BY_TYPE[topicType];

  const meat = await llmJson<MeatPack>({
    module: "desk-meat",
    config: opts.config,
    strong: true,
    temperature: 0.15,
    system: [
      "Ты шеф-редактор Shorts «ВСЕ НА ФУТБОЛ».",
      "Ролик 55–75с. Иерархия ЖЁСТКАЯ:",
      "1) main_event = главная новость темы (что случилось СЕЙЧАС). Позвоночник ролика.",
      "2) facts = МЯСО по СИТУАТИВНЫМ слотам. Мясо не заменяет main_event. Пропуск слота — норма.",
      "ИМЕНА: точность написания (Родриго Де Пауль ≠ Пауль). В facts — полная форма.",
      "В озвучке полное имя героя — не каждый раз: один раз при первом появлении, дальше фамилия/роль/он.",
      topicTypeForPrompt(),
      `Предпочтительный topic_type для этой темы: ${topicType}. Можешь скорректировать, если явно ошибочен.`,
      `Уместные слоты для ${topicType}: ${preferredSlots.join(", ")}. Другие — только если факт реально есть.`,
      voiceRulesForPrompt(),
      "JSON:",
      JSON.stringify({
        topic_type: topicType,
        main_event: "...",
        angle: "...",
        hero_names: ["Кейн", "Харри Кейн"],
        speaker_names: ["Пети", "Эммануэль Пети"],
        speaker_context: "чемпион мира-98, экс-Арсенал и сборная Франции",
        hooks: ["..."],
        facts: [
          {
            claim: "...",
            source_url: "https://...",
            evidence: "...",
            slot: preferredSlots[0],
          },
        ],
        slots_filled: preferredSlots.slice(0, 3),
        big_source_quote: {
          name: "The Athletic",
          claim: "...",
          source_url: "https://...",
        },
        discarded: ["..."],
        filler_ban: ["данных нет", "в источнике не уточняется"],
      }),
      `slots_filled: 3–4 из уместных [${preferredSlots.join(", ")}] — только то, что есть в research.`,
      "when_where: ТОЛЬКО если есть конкретная дата/место, влияющие на смысл; иначе не включать.",
      "hero_names / speaker_names — обязательные массивы (speaker_names=[] если нет спикера).",
      "hooks: 3–5; для verdict — интрига→удар без имени героя в начале.",
      "facts: 5–10 с source_url; имена в claim — полные.",
      "big_source_quote — только allowlist; иначе опусти.",
      "Запрещено строить угол вокруг «данных нет» и вокруг списка СМИ.",
    ].join("\n"),
    user: [
      lessons,
      "",
      `ТЕМА (main_event обязан совпадать по смыслу): ${opts.topic.title}`,
      `Summary: ${opts.topic.summary ?? ""}`,
      `topic_type hint: ${topicType}`,
      "",
      "=== RESEARCH NOTES ===",
      opts.research.notes,
      "",
      "=== URLS ===",
      opts.research.pages.map((p) => `${p.url} | ${p.title}`).join("\n"),
      opts.research.hits
        .slice(0, 12)
        .map((h) => `${h.title} | ${h.url}`)
        .join("\n"),
    ].join("\n"),
    maxTokens: 3000,
  });

  const resolvedType = (
    (TOPIC_TYPES as readonly string[]).includes(String(meat.topic_type))
      ? meat.topic_type
      : topicType
  ) as TopicType;

  const preferred = new Set(SLOTS_BY_TYPE[resolvedType]);
  const slots = (meat.slots_filled ?? [])
    .map((s) => String(s).trim())
    .filter((s) => (MEAT_SLOT_IDS as readonly string[]).includes(s))
    .filter((s) => preferred.has(s) || preferred.size === 0)
    .slice(0, 4);

  await opts.onProgress?.(
    `✂️ Мясо [${resolvedType}]: ${meat.facts?.length ?? 0} фактов · слоты: ${slots.join(",") || "—"} · lead: ${String(meat.main_event ?? "").slice(0, 60)}`,
  );
  return {
    topic_type: resolvedType,
    main_event: (meat.main_event ?? opts.topic.title).trim() || opts.topic.title,
    angle: meat.angle ?? opts.topic.title,
    hero_names: (meat.hero_names ?? []).map((x) => String(x).trim()).filter(Boolean),
    speaker_names: (meat.speaker_names ?? []).map((x) => String(x).trim()).filter(Boolean),
    speaker_context: meat.speaker_context ? String(meat.speaker_context).trim() : undefined,
    hooks: meat.hooks ?? [],
    facts: meat.facts ?? [],
    slots_filled: slots,
    big_source_quote: meat.big_source_quote,
    discarded: meat.discarded ?? [],
    filler_ban: meat.filler_ban ?? [],
  };
}

/** Агент 3: фактчек — выкинуть выдуманное при сокращении. */
export async function agentFactCheck(opts: {
  config: AppConfig;
  topic: TopicRow;
  research: ResearchBundle;
  meat: MeatPack;
  onProgress?: ProgressFn;
}): Promise<FactCheckReport> {
  await opts.onProgress?.("🧪 Фактчек: сверяю мясо с источниками…");

  const corpus = [
    "=== RESEARCH NOTES ===",
    opts.research.notes || "(empty)",
    "",
    "=== FETCHED PAGES ===",
    opts.research.pages
      .map((p) => `URL:${p.url}\n${p.title}\n${p.text.slice(0, 4500)}`)
      .join("\n\n---\n\n") || "(no pages)",
    "",
    "=== HIT SNIPPETS ===",
    opts.research.hits
      .slice(0, 20)
      .map((h) => `${h.title}\n${h.url}\n${h.snippet}`)
      .join("\n\n"),
  ]
    .join("\n")
    .slice(0, 20_000);

  const report = await llmJson<FactCheckReport>({
    module: "desk-factcheck",
    config: opts.config,
    strong: true,
    temperature: 0.1,
    system: [
      "Ты фактчекер. Сравни claims с CORPUS (notes + страницы + сниппеты).",
      "JSON:",
      '{"pass":true,"verified":[{"claim":"...","source_url":"...","evidence":"..."}],"rejected":[{"claim":"...","reason":"..."}],"notes":"..."}',
      "Сначала проверь MAIN_EVENT — если корпус подтверждает суть темы, включи её первой в verified.",
      "Потом supporting facts. Принимай claim, если он прямо есть в RESEARCH NOTES или на странице (цитата/формулировка).",
      "reject только если claim противоречит корпусу или полностью отсутствует.",
      "Не требуй полный HTML официального релиза, если notes уже содержат цитату MLS с URL.",
      "pass=true если MAIN_EVENT ок И всего verified >= 3.",
      "Не добавляй новых фактов от себя.",
    ].join("\n"),
    user: [
      `Тема: ${opts.topic.title}`,
      `MAIN_EVENT: ${opts.meat.main_event}`,
      "",
      "=== SUPPORTING MEAT ===",
      JSON.stringify(opts.meat.facts, null, 2),
      "",
      "=== CORPUS ===",
      corpus || opts.research.notes,
    ].join("\n"),
    maxTokens: 2800,
  });

  let verified = report.verified ?? [];
  // Гарантия: lead = main_event, если его ещё нет в списке
  const leadNorm = opts.meat.main_event.toLowerCase();
  const hasLead = verified.some(
    (v) =>
      v.claim.toLowerCase().includes(leadNorm.slice(0, 40)) ||
      leadNorm.includes(v.claim.toLowerCase().slice(0, 40)),
  );
  if (!hasLead && opts.research.pages[0]) {
    verified = [
      {
        claim: opts.meat.main_event,
        source_url: opts.research.pages[0].url,
        evidence: opts.topic.summary?.slice(0, 280) || opts.research.pages[0].title,
      },
      ...verified,
    ];
  }
  const pass = Boolean(report.pass) && verified.length >= 3;
  await opts.onProgress?.(
    `🧪 Фактчек: ${verified.length} ок · отвергнуто ${report.rejected?.length ?? 0} · ${pass ? "PASS" : "FAIL"}`,
  );
  return {
    pass,
    verified,
    rejected: report.rejected ?? [],
    notes: report.notes ?? "",
  };
}
