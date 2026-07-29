import type Database from "better-sqlite3";
import {
  bufferToFloat32,
  cosineSimilarity,
  float32ToBuffer,
} from "../../utils/http.js";
import { contentTokens, overlapScore } from "./embed.js";

export interface DedupParams {
  /** Жёсткий cosine — достаточно одного */
  hardThreshold: number;
  /** Мягкий cosine + Jaccard заголовка */
  softThreshold: number;
  titleJaccard: number;
}

export const DEFAULT_DEDUP: DedupParams = {
  hardThreshold: 0.82,
  softThreshold: 0.62,
  titleJaccard: 0.25,
};

export interface ClusterCandidate {
  id: number;
  cluster_id: number | null;
  embedding: Buffer;
  title?: string;
  body?: string | null;
}

/** Гибрид: cosine ИЛИ (мягкий cosine + пересечение слов). */
export function isNearDuplicate(
  cosine: number,
  titleJaccard: number,
  params: DedupParams = DEFAULT_DEDUP,
): boolean {
  if (cosine >= params.hardThreshold) return true;
  if (cosine >= params.softThreshold && titleJaccard >= params.titleJaccard) return true;
  // очень похожие заголовки даже при среднем эмбеддинге (разные лиды источников)
  if (titleJaccard >= 0.5 && cosine >= 0.55) return true;
  return false;
}

export function titleJaccardScore(
  titleA: string,
  bodyA: string | null | undefined,
  titleB: string,
  bodyB: string | null | undefined,
): number {
  return overlapScore(contentTokens(titleA, bodyA), contentTokens(titleB, bodyB));
}

/**
 * Находит лучший кластер среди недавних raw_items.
 */
export function findMatchingCluster(
  db: Database.Database,
  embedding: Float32Array,
  params: DedupParams,
  opts?: {
    excludeId?: number;
    lookbackDays?: number;
    title?: string;
    body?: string | null;
  },
): { clusterId: number; score: number; matchedItemId: number; jaccard: number } | null {
  const lookbackDays = opts?.lookbackDays ?? 7;
  const excludeId = opts?.excludeId;
  const rows = db
    .prepare(
      `SELECT id, cluster_id, embedding, title, substr(body, 1, 240) AS body FROM raw_items
       WHERE embedding IS NOT NULL
         AND fetched_at >= datetime('now', ?)
         ${excludeId != null ? "AND id != ?" : ""}
       ORDER BY id DESC
       LIMIT 2500`,
    )
    .all(
      ...(excludeId != null
        ? [`-${lookbackDays} days`, excludeId]
        : [`-${lookbackDays} days`]),
    ) as ClusterCandidate[];

  let best: {
    clusterId: number;
    score: number;
    matchedItemId: number;
    jaccard: number;
  } | null = null;

  const myTitle = opts?.title ?? "";
  const myBody = opts?.body ?? null;

  for (const row of rows) {
    if (!row.embedding) continue;
    const other = bufferToFloat32(row.embedding);
    const score = cosineSimilarity(embedding, other);
    const jac =
      myTitle && row.title
        ? titleJaccardScore(myTitle, myBody, row.title, row.body)
        : 0;
    if (!isNearDuplicate(score, jac, params)) continue;
    const clusterId = row.cluster_id ?? row.id;
    const rank = score + jac * 0.15;
    if (!best || rank > best.score + best.jaccard * 0.15) {
      best = { clusterId, score, matchedItemId: row.id, jaccard: jac };
    }
  }

  return best;
}

export function assignCluster(
  db: Database.Database,
  itemId: number,
  embedding: Float32Array,
  params: DedupParams,
  meta?: { title?: string; body?: string | null },
): { clusterId: number; isNew: boolean; matchScore: number | null } {
  const match = findMatchingCluster(db, embedding, params, {
    excludeId: itemId,
    title: meta?.title,
    body: meta?.body,
  });
  if (match) {
    db.prepare(`UPDATE raw_items SET cluster_id = ?, embedding = ? WHERE id = ?`).run(
      match.clusterId,
      float32ToBuffer(embedding),
      itemId,
    );
    return { clusterId: match.clusterId, isNew: false, matchScore: match.score };
  }
  db.prepare(`UPDATE raw_items SET cluster_id = ?, embedding = ? WHERE id = ?`).run(
    itemId,
    float32ToBuffer(embedding),
    itemId,
  );
  return { clusterId: itemId, isNew: true, matchScore: null };
}

/** Только расчёт без БД — для dry-run и тестов. */
export function pickClusterAmong(
  embedding: Float32Array,
  others: {
    id: number;
    clusterId: number;
    embedding: Float32Array;
    title?: string;
    body?: string | null;
  }[],
  params: DedupParams | number,
  meta?: { title?: string; body?: string | null },
): { clusterId: number; score: number } | null {
  const p: DedupParams =
    typeof params === "number"
      ? { ...DEFAULT_DEDUP, hardThreshold: params, softThreshold: Math.min(0.65, params - 0.15) }
      : params;

  let best: { clusterId: number; score: number; rank: number } | null = null;
  for (const o of others) {
    const score = cosineSimilarity(embedding, o.embedding);
    const jac =
      meta?.title && o.title
        ? titleJaccardScore(meta.title, meta.body, o.title, o.body)
        : 0;
    if (!isNearDuplicate(score, jac, p)) continue;
    const rank = score + jac * 0.15;
    if (!best || rank > best.rank) best = { clusterId: o.clusterId, score, rank };
  }
  return best ? { clusterId: best.clusterId, score: best.score } : null;
}

/**
 * Пересклейка уже лежащих в БД дублей (разные cluster_id одной новости).
 * Меньший cluster_id побеждает.
 */
export function reclusterRecent(
  db: Database.Database,
  params: DedupParams,
  lookbackDays = 5,
): { compared: number; merges: number } {
  const rows = db
    .prepare(
      `SELECT id, cluster_id, embedding, title, substr(body, 1, 240) AS body
       FROM raw_items
       WHERE embedding IS NOT NULL
         AND cluster_id IS NOT NULL
         AND fetched_at >= datetime('now', ?)
       ORDER BY id ASC
       LIMIT 3000`,
    )
    .all(`-${lookbackDays} days`) as ClusterCandidate[];

  let compared = 0;
  let merges = 0;
  const remap = new Map<number, number>(); // oldCluster -> newCluster

  const resolve = (cid: number): number => {
    let cur = cid;
    const seen = new Set<number>();
    while (remap.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = remap.get(cur)!;
    }
    return cur;
  };

  for (let i = 0; i < rows.length; i++) {
    const a = rows[i]!;
    const embA = bufferToFloat32(a.embedding);
    const clusterA = resolve(a.cluster_id ?? a.id);
    for (let j = i + 1; j < rows.length; j++) {
      const b = rows[j]!;
      const clusterB = resolve(b.cluster_id ?? b.id);
      if (clusterA === clusterB) continue;
      compared++;
      const embB = bufferToFloat32(b.embedding);
      const cos = cosineSimilarity(embA, embB);
      const jac = titleJaccardScore(a.title ?? "", a.body, b.title ?? "", b.body);
      if (!isNearDuplicate(cos, jac, params)) continue;
      const keep = Math.min(clusterA, clusterB);
      const drop = Math.max(clusterA, clusterB);
      if (keep === drop) continue;
      remap.set(drop, keep);
      db.prepare(`UPDATE raw_items SET cluster_id = ? WHERE cluster_id = ?`).run(keep, drop);
      merges++;
    }
  }

  return { compared, merges };
}
