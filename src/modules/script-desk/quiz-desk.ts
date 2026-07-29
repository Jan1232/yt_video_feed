/**
 * Викторина Shorts: загадка → пауза 3с → ответ. Только своя графика, без footage-scout.
 */

import type { AppConfig } from "../../config.js";
import { getLogger } from "../../logger.js";
import { chatCompletion } from "../../llm/client.js";
import { extractJson } from "../../utils/json.js";
import { wrapAsData } from "../../utils/sanitize.js";
import type { DeskFact } from "./agents.js";
import { checkClueDifficulty } from "./quiz-postcheck.js";

export interface QuizVisualCue {
  at_sec: number;
  element: "career_row" | "trophy" | "flag" | "number" | "silhouette";
  content: string;
  rights: "own_graphic";
}

export interface QuizPack {
  content_kind: "quiz";
  subtype: "guess_player" | "guess_club";
  title: string;
  hook: string;
  clues: string[];
  clue_timings: number[];
  reveal_pause_sec: number;
  answer: string;
  answer_reveal_text: string;
  fun_fact: string;
  cta: string;
  verified_facts: DeskFact[];
  visual_markup: QuizVisualCue[];
  footage_risk_summary: string;
  duration_sec: number;
  titles: string[];
  description: string;
  tags: string[];
  pinned_comment: string;
  social_post: string;
}

export interface QuizDeskInput {
  topicId: number;
  topicTitle: string;
  summary?: string;
  seed?: Record<string, unknown>;
  config: AppConfig;
}

function buildSystem(): string {
  return [
    "Ты сценарист Shorts «ВСЕ НА ФУТБОЛ». Формат: викторина guess_player.",
    "Механика: хук → 3–5 подсказок (СЛОЖНАЯ → ЛЁГКАЯ) → пауза 3 сек → ответ + fun_fact + CTA.",
    "Если в seed есть expected_answer / player — это и есть ответ. Не меняй героя.",
    "КРИТИЧНО: имя и фамилия ответа НЕ должны встречаться в подсказках 1..(N-1).",
    "Последнюю подсказку тоже лучше без имени — пусть зритель догадается сам.",
    "Только проверяемые факты. verified_facts: ≥3, у каждого claim + source_url.",
    "Визуал — только своя графика CapCut (карьера, трофеи, силуэт), без чужого видео.",
    "Хук: интрига без спойлера имени. CTA в телегу в конце.",
    "Верни ТОЛЬКО JSON:",
    '{"subtype":"guess_player","title":"...","hook":"...","clues":["..."],"clue_timings":[3,9,16,24],',
    '"reveal_pause_sec":3,"answer":"...","answer_reveal_text":"...","fun_fact":"...","cta":"...",',
    '"verified_facts":[{"claim":"...","source_url":"https://...","evidence":"..."}],',
    '"visual_markup":[{"at_sec":3,"element":"career_row","content":"...","rights":"own_graphic"}],',
    '"duration_sec":50,"titles":["...","..."],"description":"...","tags":["футбол","викторина"],',
    '"pinned_comment":"...","social_post":"..."}',
  ].join("\n");
}

async function generateOnce(
  opts: QuizDeskInput,
  temperature: number,
  fixNote?: string,
): Promise<{ ok: boolean; reason?: string; pack?: QuizPack }> {
  const log = getLogger("quiz-desk");
  const { config } = opts;

  const user = [
    `Тема #${opts.topicId}: ${opts.topicTitle}`,
    opts.summary ? `Суть: ${opts.summary}` : "",
    opts.seed ? wrapAsData("seed", JSON.stringify(opts.seed)) : "",
    fixNote ? `ИСПРАВЬ: ${fixNote}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const res = await chatCompletion({
    module: "quiz-desk",
    model: config.llm.strong_model,
    temperature,
    maxTokens: Math.max(config.llm.max_tokens_strong, 2500),
    messages: [
      { role: "system", content: buildSystem() },
      { role: "user", content: user },
    ],
  });

  const raw = extractJson<Partial<QuizPack> & { verified_facts?: DeskFact[] }>(res.content);
  const clues = (raw.clues ?? []).map(String).filter(Boolean);
  const answer =
    String(raw.answer ?? opts.seed?.expected_answer ?? opts.seed?.player ?? "").trim();
  const difficulty = checkClueDifficulty(clues, answer);
  if (!difficulty.pass) {
    log.warn({ reason: difficulty.reason, clues }, "quiz clue difficulty fail");
    return { ok: false, reason: difficulty.reason };
  }

  const verified = (raw.verified_facts ?? [])
    .filter((f) => f?.claim)
    .map((f) => ({
      claim: String(f.claim),
      source_url: String(f.source_url ?? ""),
      evidence: f.evidence ? String(f.evidence) : undefined,
    }));
  if (verified.length < 3) {
    return { ok: false, reason: "factcheck_gate: need ≥3 verified_facts" };
  }
  if (verified.filter((v) => v.source_url.startsWith("http")).length < 2) {
    return { ok: false, reason: "factcheck_gate: need ≥2 source_url" };
  }

  const pack: QuizPack = {
    content_kind: "quiz",
    subtype: raw.subtype === "guess_club" ? "guess_club" : "guess_player",
    title: String(raw.title ?? opts.topicTitle),
    hook: String(raw.hook ?? ""),
    clues,
    clue_timings: (raw.clue_timings ?? []).map(Number),
    reveal_pause_sec: Number(raw.reveal_pause_sec ?? 3),
    answer,
    answer_reveal_text: String(raw.answer_reveal_text ?? `Это — ${answer}.`),
    fun_fact: String(raw.fun_fact ?? ""),
    cta: String(raw.cta ?? "Сколько намёков понадобилось? Пиши в телегу"),
    verified_facts: verified,
    visual_markup: (raw.visual_markup ?? []).map((v) => ({
      at_sec: Number(v.at_sec ?? 0),
      element: v.element ?? "career_row",
      content: String(v.content ?? ""),
      rights: "own_graphic" as const,
    })),
    footage_risk_summary: "нет внешнего футажа, только своя графика",
    duration_sec: Number(raw.duration_sec ?? 50),
    titles: (raw.titles ?? [opts.topicTitle]).map(String).slice(0, 8),
    description: String(raw.description ?? ""),
    tags: (raw.tags ?? ["футбол", "викторина", "угадай"]).map(String),
    pinned_comment: String(raw.pinned_comment ?? "С какого намёка угадал?"),
    social_post: String(raw.social_post ?? ""),
  };

  if (!pack.hook || pack.clues.length < 3) {
    return { ok: false, reason: "incomplete_pack" };
  }

  return { ok: true, pack };
}

export async function runQuizDesk(opts: QuizDeskInput): Promise<{
  ok: boolean;
  reason?: string;
  pack?: QuizPack;
}> {
  const log = getLogger("quiz-desk");
  try {
    let result = await generateOnce(opts, 0.35);
    if (!result.ok && result.reason?.includes("палит")) {
      log.info("quiz retry after clue leak");
      result = await generateOnce(opts, 0.25, result.reason);
    }
    if (!result.ok && result.reason?.startsWith("factcheck")) {
      log.info("quiz retry after factcheck");
      result = await generateOnce(opts, 0.3, result.reason);
    }
    return result;
  } catch (err) {
    log.warn({ err }, "quiz-desk failed");
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** Упаковать QuizPack в script_json для content_packs / CapCut. */
export function quizPackToScriptJson(pack: QuizPack): {
  hook: string;
  duration_sec: number;
  phrases: Array<{ start_sec: number; end_sec: number; text: string; note?: string }>;
  cta: string;
  montage_notes: string[];
} {
  const phrases: Array<{ start_sec: number; end_sec: number; text: string; note?: string }> = [];
  const timings =
    pack.clue_timings.length >= pack.clues.length
      ? pack.clue_timings
      : pack.clues.map((_, i) => 3 + i * 7);

  for (let i = 0; i < pack.clues.length; i++) {
    const start = timings[i] ?? 3 + i * 7;
    const end = timings[i + 1] ?? start + 6;
    phrases.push({
      start_sec: start,
      end_sec: end,
      text: pack.clues[i]!,
      note: `подсказка ${i + 1}`,
    });
  }
  const pauseStart = phrases.at(-1)?.end_sec ?? 24;
  phrases.push({
    start_sec: pauseStart,
    end_sec: pauseStart + pack.reveal_pause_sec,
    text: "…",
    note: `ПАУЗА ${pack.reveal_pause_sec}с — зритель угадывает`,
  });
  phrases.push({
    start_sec: pauseStart + pack.reveal_pause_sec,
    end_sec: pauseStart + pack.reveal_pause_sec + 10,
    text: `${pack.answer_reveal_text} ${pack.fun_fact}`.trim(),
    note: "reveal",
  });

  return {
    hook: pack.hook,
    duration_sec: pack.duration_sec,
    phrases,
    cta: pack.cta,
    montage_notes: [
      "🟢 Только своя графика CapCut — без чужого видео / трансляций",
      ...pack.visual_markup.map((v) => `${v.at_sec}с: ${v.element} — ${v.content}`),
      `Пауза ${pack.reveal_pause_sec}с перед ответом (чёрный экран / таймер)`,
      `Ответ: ${pack.answer}`,
    ],
  };
}
