/**
 * Реэкспорт модулей. Не реализованные — throw.
 */
export { runFootballNews } from "./football-news/index.js";
export { runTopicScoring } from "./topic-scoring/index.js";
export { runScriptWriter } from "./script-writer/index.js";
export { runYtAnalyticsCollect } from "./yt-analytics/index.js";
export { registerVideo } from "./yt-analytics/videos.js";

export async function runYtAnalyticsInsights(): Promise<{ insightId: number | null }> {
  const { getDb } = await import("../db/index.js");
  const { loadConfig } = await import("../config.js");
  const db = getDb();
  const config = loadConfig();
  const count = (db.prepare(`SELECT COUNT(*) AS c FROM videos`).get() as { c: number }).c;
  if (count < config.yt_analytics.min_videos_for_insights) {
    throw new Error(
      `Insights рано: ${count}/${config.yt_analytics.min_videos_for_insights} роликов. Этап 6 — после набора выборки.`,
    );
  }
  throw new Error("Модуль yt-analytics (выводы) ещё не реализован. Этап 6 по ТЗ.");
}
