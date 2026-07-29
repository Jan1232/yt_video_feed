/**
 * Дешёвые regex-префильтры перед эмбеддингом.
 * Релевантность «под тему» — в relevance-semantic.ts (косинус).
 */

const HARD_NOISE =
  /\b(sales\s+interview|project\s+manager|citizenship|n-400|musical|where\s+are\s+they\s+now|minute\s+clinic|full\s+match\s+simulation|refcam\s+pov)\b/i;

const INCIDENT_WORDS =
  /\b(brawls?|fights?|fighting|mass\s+brawl|драка|сотрясен|concussion|heated\s+moments?|brutal\s+fouls?)\b/i;

export function hardPrefilter(
  title: string,
  channelTitle: string,
  topicBlob: string,
): { drop: boolean; reason?: string } {
  const blob = `${title} ${channelTitle}`.toLowerCase();
  if (HARD_NOISE.test(blob)) return { drop: true, reason: "noise" };
  if (INCIDENT_WORDS.test(blob) && !INCIDENT_WORDS.test(topicBlob.toLowerCase())) {
    return { drop: true, reason: "чужой сюжет (fight/fouls не в теме)" };
  }
  return { drop: false };
}

/** @deprecated лексический скоринг убран — используй hardPrefilter + semanticRelevance */
export function relevanceScore(
  title: string,
  channelTitle: string,
  _ctx: { mainEvent?: string; topicTitle?: string; scriptHint?: string },
): { score: number; ok: boolean; reason?: string } {
  const topicBlob = `${_ctx.mainEvent ?? ""} ${_ctx.topicTitle ?? ""} ${_ctx.scriptHint ?? ""}`;
  const pre = hardPrefilter(title, channelTitle, topicBlob);
  if (pre.drop) return { score: -100, ok: false, reason: pre.reason };
  return { score: 0, ok: true, reason: "pass-prefilter" };
}
