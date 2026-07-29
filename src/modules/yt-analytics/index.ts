import { google } from "googleapis";
import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import type { SnapshotLabel, VideoRow } from "../../db/types.js";
import { getLogger } from "../../logger.js";
import { getAuthorizedClient } from "./oauth.js";

export interface CollectResult {
  checked: number;
  snapshots_written: number;
  skipped: number;
  errors: Array<{ video_id: number; error: string }>;
}

function hoursSince(iso: string): number {
  return (Date.now() - Date.parse(iso)) / 3_600_000;
}

function ymd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Ближайшая точка retention к 3 секундам. */
export function retentionAt3s(
  rows: Array<{ elapsed: number; ratio: number }>,
  durationSec: number,
): number | null {
  if (!rows.length || durationSec <= 0) return null;
  const target = Math.min(1, 3 / durationSec);
  let best = rows[0]!;
  let bestDist = Math.abs(best.elapsed - target);
  for (const r of rows) {
    const d = Math.abs(r.elapsed - target);
    if (d < bestDist) {
      best = r;
      bestDist = d;
    }
  }
  return best.ratio;
}

async function fetchVideoDurationSec(
  youtube: ReturnType<typeof google.youtube>,
  videoId: string,
): Promise<number> {
  const res = await youtube.videos.list({
    part: ["contentDetails"],
    id: [videoId],
  });
  const dur = res.data.items?.[0]?.contentDetails?.duration ?? "PT0S";
  return parseIsoDuration(dur);
}

/** PT1M5S → seconds */
export function parseIsoDuration(iso: string): number {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (
    Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
  );
}

async function fetchBasicMetrics(
  analytics: ReturnType<typeof google.youtubeAnalytics>,
  videoId: string,
  startDate: string,
  endDate: string,
): Promise<{
  views: number | null;
  likes: number | null;
  comments: number | null;
  avgViewPercentage: number | null;
  subscribersGained: number | null;
  raw: unknown;
}> {
  const res = await analytics.reports.query({
    ids: "channel==MINE",
    startDate,
    endDate,
    metrics:
      "views,likes,comments,averageViewPercentage,subscribersGained",
    filters: `video==${videoId}`,
  });
  const row = res.data.rows?.[0];
  const headers = res.data.columnHeaders?.map((h) => h.name) ?? [];
  const get = (name: string): number | null => {
    if (!row) return null;
    const i = headers.indexOf(name);
    if (i < 0) return null;
    const v = row[i];
    return typeof v === "number" ? v : Number(v);
  };
  return {
    views: get("views"),
    likes: get("likes"),
    comments: get("comments"),
    avgViewPercentage: get("averageViewPercentage"),
    subscribersGained: get("subscribersGained"),
    raw: res.data,
  };
}

async function fetchRetentionCurve(
  analytics: ReturnType<typeof google.youtubeAnalytics>,
  videoId: string,
  startDate: string,
  endDate: string,
): Promise<Array<{ elapsed: number; ratio: number }>> {
  try {
    const res = await analytics.reports.query({
      ids: "channel==MINE",
      startDate,
      endDate,
      metrics: "audienceWatchRatio",
      dimensions: "elapsedVideoTimeRatio",
      filters: `video==${videoId}`,
    });
    const rows = res.data.rows ?? [];
    return rows.map((r) => ({
      elapsed: Number(r[0]),
      ratio: Number(r[1]),
    }));
  } catch {
    return [];
  }
}

function neededLabels(
  video: VideoRow,
  config: AppConfig,
  existing: Set<string>,
): SnapshotLabel[] {
  const ageH = hoursSince(video.published_at);
  const out: SnapshotLabel[] = [];
  for (const snap of config.yt_analytics.snapshots) {
    if (existing.has(snap.label)) continue;
    if (ageH >= snap.hours) out.push(snap.label);
  }
  return out;
}

/**
 * Сбор снимков метрик для роликов, достигших порога 24h / 48h / 7d.
 * Идемпотентно: UNIQUE(video_id, snapshot_label).
 */
export async function runYtAnalyticsCollect(
  options: { db?: Database.Database; config?: AppConfig; forceVideoId?: number } = {},
): Promise<CollectResult> {
  const config = options.config ?? loadConfig();
  const db = options.db ?? getDb();
  const log = getLogger("yt-analytics");

  const auth = await getAuthorizedClient();
  const youtube = google.youtube({ version: "v3", auth });
  const analytics = google.youtubeAnalytics({ version: "v2", auth });

  let videos = db
    .prepare(`SELECT * FROM videos ORDER BY published_at ASC`)
    .all() as VideoRow[];
  if (options.forceVideoId) {
    videos = videos.filter((v) => v.id === options.forceVideoId);
  }

  const result: CollectResult = {
    checked: videos.length,
    snapshots_written: 0,
    skipped: 0,
    errors: [],
  };

  const insert = db.prepare(
    `INSERT INTO metrics
      (video_id, snapshot_at, snapshot_label, views, retention_3s, avg_view_percentage,
       likes, comments, subscribers_gained, swipe_away, raw_json)
     VALUES (?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(video_id, snapshot_label) DO NOTHING`,
  );

  for (const video of videos) {
    const existingRows = db
      .prepare(`SELECT snapshot_label FROM metrics WHERE video_id = ?`)
      .all(video.id) as { snapshot_label: string }[];
    const existing = new Set(existingRows.map((r) => r.snapshot_label));
    const labels = neededLabels(video, config, existing);
    if (labels.length === 0) {
      result.skipped++;
      continue;
    }

    const published = new Date(video.published_at);
    const startDate = ymd(published);
    const endDate = ymd(new Date());

    try {
      const durationSec = await fetchVideoDurationSec(youtube, video.youtube_video_id);
      const basic = await fetchBasicMetrics(
        analytics,
        video.youtube_video_id,
        startDate,
        endDate,
      );
      const curve = await fetchRetentionCurve(
        analytics,
        video.youtube_video_id,
        startDate,
        endDate,
      );
      const retention3s = retentionAt3s(curve, durationSec || 40);

      for (const label of labels) {
        const info = insert.run(
          video.id,
          label,
          basic.views,
          retention3s,
          basic.avgViewPercentage,
          basic.likes,
          basic.comments,
          basic.subscribersGained,
          null, // swipe_away — нет в стандартном Analytics API
          JSON.stringify({
            basic: basic.raw,
            retention_points: curve.length,
            duration_sec: durationSec,
          }),
        );
        if (info.changes > 0) {
          result.snapshots_written++;
          log.info(
            { videoId: video.id, yt: video.youtube_video_id, label, retention3s },
            "metrics snapshot",
          );
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.errors.push({ video_id: video.id, error: message });
      log.error({ err: message, videoId: video.id }, "metrics collect failed");
    }
  }

  log.info(result, "yt-analytics collect done");
  return result;
}
