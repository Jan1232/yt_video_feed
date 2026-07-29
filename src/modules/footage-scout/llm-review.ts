/**
 * LLM-ревью топ-кандидатов футажа по метаданным (не пиксели).
 */

import type { AppConfig } from "../../config.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import { wrapAsData } from "../../utils/sanitize.js";

export type ClipType =
  | "interview"
  | "presser"
  | "highlights"
  | "goals"
  | "analysis"
  | "fan_edit"
  | "other";

export interface LlmFootageVerdict {
  videoId: string;
  clip_type: ClipType;
  usefulness: number;
  usable_moments: string;
  rights_note: string;
  drop: boolean;
  reason: string;
}

interface ReviewCandidate {
  videoId: string;
  title: string;
  description: string;
  tags: string[];
  channelTitle: string;
  durationSec: number | null;
}

export async function reviewFootageWithLlm(
  config: AppConfig,
  topicBlob: string,
  candidates: ReviewCandidate[],
): Promise<LlmFootageVerdict[]> {
  if (candidates.length === 0) return [];
  const log = getLogger("footage-scout");

  const system = [
    "Ты — видеоредактор канала «ВСЕ НА ФУТБОЛ». Оцениваешь ролики-КАНДИДАТЫ",
    "для нарезки под конкретную тему. Ты НЕ скачиваешь видео — судишь по метаданным.",
    "Для каждого кандидата верни:",
    "  clip_type — тип ролика (interview|presser|highlights|goals|analysis|fan_edit|other)",
    "  usefulness 0..10 — насколько годится под ЭТУ тему в нарезку CapCut",
    "  usable_moments — какие моменты видно из title/description (тайминги если есть)",
    "  rights_note — официальный источник (клуб/лига/бродкастер) или фан-канал",
    "  drop=true — если это НЕ про тему / компиляция драк / кликбейт-реакция",
    "Верни ТОЛЬКО JSON-массив, порядок = порядок входа.",
    '[{"videoId":"...","clip_type":"...","usefulness":n,"usable_moments":"...","rights_note":"...","drop":false,"reason":"..."}]',
  ].join("\n");

  const payload = candidates.map((c) => ({
    videoId: c.videoId,
    title: c.title,
    description: c.description.slice(0, 500),
    tags: c.tags.slice(0, 15),
    channel: c.channelTitle,
    durationSec: c.durationSec,
  }));

  const user = [
    "ТЕМА РОЛИКА:",
    topicBlob.slice(0, 600),
    "",
    wrapAsData("candidates", JSON.stringify(payload, null, 2)),
  ].join("\n");

  const res = await chatCompletion({
    module: "footage-llm-review",
    model: config.llm.strong_model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    maxTokens: config.llm.max_tokens_strong ?? 2000,
    temperature: 0.2,
  });

  try {
    const raw = extractJson<LlmFootageVerdict[] | { verdicts?: LlmFootageVerdict[] }>(res.content);
    const list = Array.isArray(raw) ? raw : (raw.verdicts ?? []);
    return list.map((v) => ({
      videoId: String(v.videoId ?? ""),
      clip_type: (v.clip_type as ClipType) || "other",
      usefulness: Number(v.usefulness ?? 0),
      usable_moments: String(v.usable_moments ?? ""),
      rights_note: String(v.rights_note ?? ""),
      drop: Boolean(v.drop),
      reason: String(v.reason ?? ""),
    }));
  } catch (err) {
    log.warn({ err }, "footage llm review parse fail");
    return [];
  }
}
