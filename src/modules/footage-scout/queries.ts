/**
 * Динамические поисковые запросы строго под тему ролика.
 * Никаких шаблонов по topic_type (scandal→brawl и т.п.).
 * После LLM/fallback — sanitize: выкидываем чужие сюжеты (fight/brawl), если их нет в теме.
 */

import type { AppConfig } from "../../config.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import type { TopicType } from "../script-desk/topic-type.js";

export interface FootageQueryInput {
  topicType: TopicType | string;
  mainEvent: string;
  heroNames: string[];
  speakerNames: string[];
  topicTitle?: string;
  teams?: string[];
  scriptHint?: string;
  yearHint?: number;
}

function uniq(qs: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const q of qs) {
    const t = q.replace(/\s+/g, " ").trim();
    if (t.length < 4) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** Известные имена/сущности → латиница для YouTube. */
const NAME_FIX: Array<[RegExp, string]> = [
  [/зинедин\s+зидан/gi, "Zinedine Zidane"],
  [/зидан/gi, "Zidane"],
  [/дидье\s+дешам[аыуе]?/gi, "Didier Deschamps"],
  [/дешам[аыуе]?/gi, "Deschamps"],
  [/винисиус(?:\s+жуниор)?/gi, "Vinicius Junior"],
  [/винисиуш/gi, "Vinicius"],
  [/жуниор/gi, "Junior"],
  [/кукурель[яиеью]/gi, "Cucurella"],
  [/осимхен/gi, "Osimhen"],
  [/демонс[эе]/gi, "Demontse"],
  [/матильда/gi, "Mathilde"],
  [/марк(?=\s|$)/gi, "Marc"],
  [/франци[яиею]/gi, "France"],
  [/франц(?:узск)?(?:ой|ая|ую)?\s+сборн/gi, "France national team"],
  [/сборн(?:ая|ой|ую)\s+франц/gi, "France national team"],
  [/арсенал/gi, "Arsenal"],
  [/челси/gi, "Chelsea"],
  [/мец/gi, "Metz"],
  [/ситтард/gi, "Sittard"],
  [/фортун[аы]/gi, "Fortuna"],
  [/галатасарай/gi, "Galatasaray"],
  [/кейна?/gi, "Kane"],
  [/харри/gi, "Harry"],
  [/пети/gi, "Petit"],
  [/инфантино/gi, "Infantino"],
  [/турци[яиею]/gi, "Turkey"],
  [/итали[яиею]/gi, "Italy"],
  [/реал(?:ом|а|у)?(?:\s+мадрид)?/gi, "Real Madrid"],
];

const CHAR_MAP: Record<string, string> = {
  а: "a",
  б: "b",
  в: "v",
  г: "g",
  д: "d",
  е: "e",
  ё: "e",
  ж: "zh",
  з: "z",
  и: "i",
  й: "y",
  к: "k",
  л: "l",
  м: "m",
  н: "n",
  о: "o",
  п: "p",
  р: "r",
  с: "s",
  т: "t",
  у: "u",
  ф: "f",
  х: "kh",
  ц: "ts",
  ч: "ch",
  ш: "sh",
  щ: "shch",
  ъ: "",
  ы: "y",
  ь: "",
  э: "e",
  ю: "yu",
  я: "ya",
};

export function toLatinQuery(s: string): string {
  let out = s;
  for (const [re, lat] of NAME_FIX) out = out.replace(re, lat);
  out = out
    .split("")
    .map((ch) => {
      const lower = ch.toLowerCase();
      const mapped = CHAR_MAP[lower];
      if (mapped === undefined) return ch;
      return ch === lower ? mapped : mapped.charAt(0).toUpperCase() + mapped.slice(1);
    })
    .join("");
  return out.replace(/\s+/g, " ").trim();
}

/**
 * Команды/сборные только из якорных текстов темы (main_event, title),
 * НЕ из полного сценария — там часто «с Реалом» как биография, не сюжет ролика.
 */
export function extractTeamsFromText(...texts: string[]): string[] {
  const blob = texts.join(" ");
  const found: string[] = [];
  const patterns: Array<{ re: RegExp; en: string }> = [
    // \w не матчит кириллицу — [а-яё]*
    { re: /сборн[а-яё]*\s+франц|\bфранци|france\s+national|\bfrance\b|\bfff\b/i, en: "France" },
    { re: /сборн[а-яё]*\s+испан|spain\s+national/i, en: "Spain" },
    { re: /сборн[а-яё]*\s+англи|england\s+national/i, en: "England" },
    { re: /сборн[а-яё]*\s+герман|germany\s+national/i, en: "Germany" },
    { re: /сборн[а-яё]*\s+итал|italy\s+national/i, en: "Italy" },
    { re: /сборн[а-яё]*\s+бразил|brazil\s+national/i, en: "Brazil" },
    { re: /мец|metz/i, en: "Metz" },
    { re: /фортун[аы].*ситтард|fortuna\s*sittard/i, en: "Fortuna Sittard" },
    { re: /галатасарай|galatasaray/i, en: "Galatasaray" },
    { re: /наполи|napoli/i, en: "Napoli" },
    { re: /реал(?:\s+мадрид)?|real\s+madrid/i, en: "Real Madrid" },
    { re: /барселон|barcelona/i, en: "Barcelona" },
    { re: /\bpsg\b|псж/i, en: "PSG" },
    { re: /бавари|bayern/i, en: "Bayern" },
    { re: /арсенал|arsenal/i, en: "Arsenal" },
    { re: /ливерпул|liverpool/i, en: "Liverpool" },
    { re: /челси|chelsea/i, en: "Chelsea" },
    { re: /манчестер\s+юнайтед|manchester\s+united/i, en: "Manchester United" },
    { re: /манчестер\s+сити|manchester\s+city/i, en: "Manchester City" },
    { re: /тоттенх|tottenham/i, en: "Tottenham" },
    { re: /ювентус|juventus/i, en: "Juventus" },
    { re: /спартак/i, en: "Spartak" },
    { re: /зенит/i, en: "Zenit" },
    { re: /цска/i, en: "CSKA" },
    { re: /краснодар/i, en: "Krasnodar" },
  ];
  for (const { re, en } of patterns) {
    if (re.test(blob) && !found.includes(en)) found.push(en);
  }
  return found;
}

const STOP_WORDS = new Set([
  "это",
  "этот",
  "эта",
  "после",
  "перед",
  "когда",
  "чтобы",
  "также",
  "очень",
  "свой",
  "свою",
  "своей",
  "года",
  "лет",
  "the",
  "and",
  "with",
  "from",
  "that",
  "this",
  "after",
  "before",
  "возглавил",
  "возглавляет",
  "официально",
]);

/** Слова инцидента — нельзя в запрос, если их нет в теме. */
const INCIDENT_QUERY =
  /\b(brawl|brawls|fight|fights|fighting|melee|mass\s+fight|mass\s+brawl|драка|драк[аиуе]|сотрясен|concussion|referee\s+falling|heated\s+moments?|brutal\s+fouls?)\b/i;

export function topicAllowsIncident(topicText: string): boolean {
  return INCIDENT_QUERY.test(topicText);
}

/** Выкидываем запросы с чужим сюжетом; чистим мусор. */
export function sanitizeFootageQueries(queries: string[], topicText: string): string[] {
  const allowIncident = topicAllowsIncident(topicText);
  const out: string[] = [];
  for (const raw of queries) {
    let q = raw.replace(/\s+/g, " ").trim();
    if (q.length < 4) continue;
    if (!allowIncident && INCIDENT_QUERY.test(q)) continue;
    // отсечь «транслит-простыни» длиннее ~70 символов без латиницы-имён
    if (q.length > 90) q = q.slice(0, 90).replace(/\s+\S*$/, "");
    out.push(q);
  }
  return uniq(out);
}

export function eventKeywords(...texts: string[]): string[] {
  const blob = texts.join(" ");
  const raw = blob
    .split(/[^a-zA-Zа-яё0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !STOP_WORDS.has(t.toLowerCase()));
  return [...new Set(raw)].slice(0, 12);
}

/** Fallback: только сущности темы (герой + команда события + суть). */
export function buildFootageQueriesFallback(input: FootageQueryInput): string[] {
  const hero = input.heroNames[0] ?? "";
  const heroLat = hero ? toLatinQuery(hero) : "";
  // Команды только из main_event/title — не из scriptHint
  const teams = [
    ...(input.teams ?? []),
    ...extractTeamsFromText(input.mainEvent, input.topicTitle ?? "", ...input.heroNames),
  ].filter((t, i, a) => a.indexOf(t) === i);

  const keys = eventKeywords(input.mainEvent, input.topicTitle ?? "");
  const keysLat = keys.map((k) => toLatinQuery(k)).filter((k) => k.length >= 4);
  const qs: string[] = [];

  const primary = teams[0] ?? "";
  const isCoachTopic = /тренер|возглав|coach|manager|appoint|сборн/i.test(
    `${input.mainEvent} ${input.topicTitle ?? ""} ${input.topicType}`,
  );
  if (heroLat && primary) {
    qs.push(`${heroLat} ${primary}`);
    if (isCoachTopic) {
      qs.push(`${heroLat} ${primary} coach`);
      qs.push(`${heroLat} ${primary} manager`);
    }
  }
  if (heroLat) {
    qs.push(heroLat);
    if (isCoachTopic && /france|франц/i.test(primary)) {
      qs.push(`${heroLat} France coach`);
    }
  }
  // Короткий event на латинице
  const eventLat = toLatinQuery(input.mainEvent).slice(0, 70);
  if (eventLat.length >= 10) qs.push(eventLat);
  if (input.topicTitle) {
    const t = toLatinQuery(input.topicTitle).slice(0, 70);
    if (t.length >= 8) qs.push(t);
  }
  // ключевые слова события + герой
  for (const k of keysLat.slice(0, 3)) {
    if (heroLat && !heroLat.toLowerCase().includes(k.toLowerCase())) {
      qs.push(`${heroLat} ${k}`);
    }
  }

  const topicText = [input.mainEvent, input.topicTitle ?? "", input.scriptHint ?? ""].join(" ");
  return sanitizeFootageQueries(qs, topicText).slice(0, 8);
}

export async function planFootageQueries(
  input: FootageQueryInput,
  config: AppConfig,
): Promise<string[]> {
  const log = getLogger("footage-scout");
  // Только якоря темы — не полный сценарий (биография «с Реалом» не должна стать клубом поиска)
  const teams = [
    ...(input.teams ?? []),
    ...extractTeamsFromText(input.mainEvent, input.topicTitle ?? "", ...input.heroNames),
  ].filter((t, i, a) => a.indexOf(t) === i);

  const topicText = [input.mainEvent, input.topicTitle ?? "", input.scriptHint ?? ""].join(" ");
  const fallback = buildFootageQueriesFallback({ ...input, teams });

  try {
    const res = await chatCompletion({
      module: "footage-query-plan",
      model: config.llm.filter_model,
      temperature: 0.15,
      maxTokens: 500,
      messages: [
        {
          role: "system",
          content: [
            "Ты составляешь поисковые запросы YouTube для футажа Shorts.",
            "Запросы = ИМЕННО эта новость: герой + команда события + суть (назначение, уход, цитата, матч).",
            "Запрещено: brawl, fight, mass fight, heated moments, fouls — если тема не про драку/фолы.",
            "Запрещено: подменять сюжет биографией (если новость «Зидан — тренер Франции», НЕ ищи Real Madrid goals/El Clasico).",
            "Имена латиницей: Zidane, Deschamps, Cucurella, France.",
            "5–8 коротких запросов (до 8 слов). JSON: {\"queries\":[\"...\"]}",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            topic_title: input.topicTitle,
            main_event: input.mainEvent,
            topic_type_hint: input.topicType,
            hero_names: input.heroNames,
            speaker_names: input.speakerNames,
            teams_in_event: teams,
            script_hint: (input.scriptHint ?? "").slice(0, 280),
            year: input.yearHint ?? new Date().getFullYear(),
            note: "teams_in_event — только команды сюжета; не добавляй клубы из карьеры героя",
          }),
        },
      ],
    });

    const raw = extractJson<{ queries?: string[] }>(res.content);
    const planned = (raw.queries ?? []).map((q) => String(q).trim()).filter((q) => q.length >= 4);

    if (planned.length >= 3) {
      const merged = sanitizeFootageQueries([...planned, ...fallback], topicText).slice(0, 10);
      log.info({ n: merged.length, sample: merged.slice(0, 4) }, "footage queries from LLM");
      return merged;
    }
    log.warn({ planned }, "footage LLM queries thin — fallback");
  } catch (err) {
    log.warn({ err }, "footage query plan failed — fallback");
  }

  return fallback;
}

/** @deprecated */
export function buildFootageQueries(input: FootageQueryInput): string[] {
  return buildFootageQueriesFallback(input);
}
