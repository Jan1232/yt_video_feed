import type Database from "better-sqlite3";
import { getDb } from "../../db/index.js";
import { getLogger } from "../../logger.js";

export interface RegisterVideoOptions {
  youtubeVideoId: string;
  title: string;
  publishedAt: string; // ISO
  topicId?: number | null;
  contentPackId?: number | null;
  platforms?: string[];
}

/** Зарегистрировать опубликованный ролик (после ручной публикации). */
export function registerVideo(
  opts: RegisterVideoOptions,
  db: Database.Database = getDb(),
): { id: number; created: boolean } {
  const existing = db
    .prepare(`SELECT id FROM videos WHERE youtube_video_id = ?`)
    .get(opts.youtubeVideoId) as { id: number } | undefined;
  if (existing) {
    return { id: existing.id, created: false };
  }

  const result = db
    .prepare(
      `INSERT INTO videos
        (youtube_video_id, topic_id, content_pack_id, title_used, published_at, platforms_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.youtubeVideoId,
      opts.topicId ?? null,
      opts.contentPackId ?? null,
      opts.title,
      opts.publishedAt,
      JSON.stringify(opts.platforms ?? ["youtube"]),
    );

  const id = Number(result.lastInsertRowid);

  if (opts.topicId) {
    db.prepare(
      `UPDATE topics SET status = 'published', updated_at = datetime('now') WHERE id = ?`,
    ).run(opts.topicId);
  }

  getLogger("yt-analytics").info({ id, youtubeVideoId: opts.youtubeVideoId }, "video registered");
  return { id, created: true };
}
