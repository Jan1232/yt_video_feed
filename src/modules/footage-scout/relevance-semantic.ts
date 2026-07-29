/**
 * Семантическая релевантность кандидата к теме (e5-small via embedSemantic).
 * Префикс query: уже внутри embedSemantic — снаружи НЕ дублировать.
 */

import { cosineSimilarity } from "../../utils/http.js";
import { embedSemantic } from "../embed/semantic.js";

export interface SemRelevanceInput {
  title: string;
  description: string;
  tags: string[];
  channelTitle: string;
}

export interface TopicVectorCtx {
  mainEvent: string;
  topicTitle?: string;
  heroNames: string[];
  scriptHint?: string;
}

/** Вектор темы. Считается ОДИН раз на run. */
export async function buildTopicVector(ctx: TopicVectorCtx): Promise<Float32Array> {
  const blob = [
    ctx.mainEvent,
    ctx.topicTitle ?? "",
    ctx.heroNames.join(" "),
    ctx.scriptHint ?? "",
  ]
    .filter(Boolean)
    .join(". ");
  return embedSemantic(blob);
}

/** Косинус темы и кандидата, 0..1. */
export async function semanticRelevance(
  topicVec: Float32Array,
  v: SemRelevanceInput,
): Promise<number> {
  const blob = [v.title, v.description.slice(0, 600), v.tags.join(" "), v.channelTitle]
    .filter(Boolean)
    .join(". ");
  const vidVec = await embedSemantic(blob);
  return cosineSimilarity(topicVec, vidVec);
}
