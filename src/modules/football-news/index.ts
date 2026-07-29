import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import { getLogger } from "../../logger.js";
import {
  bufferToFloat32,
  float32ToBuffer,
  withRetries,
} from "../../utils/http.js";
import { assignCluster, pickClusterAmong, reclusterRecent, type DedupParams } from "./cluster.js";
import { buildEmbedInput, embedText } from "./embed.js";
import { fetchRssXml, parseRssFeed, type ParsedRssItem } from "./rss.js";
import { markSourceFetched, syncRssSources, type SyncedSource } from "./sources.js";

export interface SourceRunResult {
  source_key: string;
  name: string;
  ok: boolean;
  fetched: number;
  inserted: number;
  skipped_dup: number;
  clusters_new: number;
  clusters_joined: number;
  error?: string;
}

export interface FootballNewsResult {
  dry_run: boolean;
  inserted: number;
  skipped_dup: number;
  clusters_new: number;
  clusters_joined: number;
  recluster_merges?: number;
  sources: SourceRunResult[];
}

export interface RunFootballNewsOptions {
  dryRun?: boolean;
  fetchFn?: typeof fetch;
  config?: AppConfig;
  db?: Database.Database;
  /** После сбора — пересклеить дубли в БД */
  recluster?: boolean;
}

type DryMemoryItem = {
  id: number;
  clusterId: number;
  embedding: Float32Array;
  title?: string;
  body?: string | null;
};

function dedupParams(config: AppConfig): DedupParams {
  const d = config.football_news.dedup;
  return {
    hardThreshold: d.similarity_threshold,
    softThreshold: d.soft_similarity,
    titleJaccard: d.title_jaccard,
  };
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  }
  const n = Math.max(1, Math.min(concurrency, items.length || 1));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

function insertRawItem(
  db: Database.Database,
  sourceId: number,
  item: ParsedRssItem,
  embedding: Float32Array,
): { id: number; inserted: boolean } {
  const existing = db
    .prepare(`SELECT id FROM raw_items WHERE source_id = ? AND external_id = ?`)
    .get(sourceId, item.externalId) as { id: number } | undefined;

  if (existing) {
    return { id: existing.id, inserted: false };
  }

  const result = db
    .prepare(
      `INSERT INTO raw_items
        (source_id, external_id, title, body, url, published_at, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sourceId,
      item.externalId,
      item.title,
      item.body,
      item.url,
      item.publishedAt,
      float32ToBuffer(embedding),
    );

  return { id: Number(result.lastInsertRowid), inserted: true };
}

async function fetchSourceItems(
  source: SyncedSource,
  opts: { config: AppConfig; fetchFn: typeof fetch },
): Promise<{ source: SyncedSource; items: ParsedRssItem[]; error?: string }> {
  const log = getLogger("football-news");
  const fn = opts.config.football_news;
  try {
    log.info({ source: source.sourceKey, url: source.url }, "fetch rss");
    const xml = await withRetries(() => fetchRssXml(source.url, opts.fetchFn), {
      maxRetries: fn.max_retries,
      baseMs: fn.retry_base_ms,
      timeoutMs: fn.request_timeout_ms,
      label: `rss:${source.sourceKey}`,
      onRetry: (err, attempt) => {
        log.warn(
          { source: source.sourceKey, attempt, err: String(err) },
          "rss retry",
        );
      },
    });
    const items = await parseRssFeed(xml);
    return { source, items };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error({ source: source.sourceKey, err: message }, "rss source failed");
    return { source, items: [], error: message };
  }
}

function ingestItems(
  source: SyncedSource,
  items: ParsedRssItem[],
  opts: {
    config: AppConfig;
    db: Database.Database;
    dryRun: boolean;
    dryMemory: DryMemoryItem[];
    nextDryId: { n: number };
  },
): SourceRunResult {
  const params = dedupParams(opts.config);
  const maxChars = opts.config.football_news.dedup.embedding_text_chars;
  let inserted = 0;
  let skipped = 0;
  let clustersNew = 0;
  let clustersJoined = 0;

  for (const item of items) {
    const embedInput = buildEmbedInput(item.title, item.body, maxChars);
    const embedding = embedText(embedInput);

    if (opts.dryRun) {
      const exists = opts.db
        .prepare(`SELECT id FROM raw_items WHERE source_id = ? AND external_id = ?`)
        .get(source.id, item.externalId) as { id: number } | undefined;
      if (exists) {
        skipped++;
        continue;
      }
      const match = pickClusterAmong(embedding, opts.dryMemory, params, {
        title: item.title,
        body: item.body,
      });
      const id = opts.nextDryId.n++;
      const clusterId = match?.clusterId ?? id;
      opts.dryMemory.push({
        id,
        clusterId,
        embedding,
        title: item.title,
        body: item.body,
      });
      if (match) clustersJoined++;
      else clustersNew++;
      inserted++;
      continue;
    }

    const { id, inserted: wasNew } = insertRawItem(opts.db, source.id, item, embedding);
    if (!wasNew) {
      skipped++;
      continue;
    }
    inserted++;
    const cluster = assignCluster(opts.db, id, embedding, params, {
      title: item.title,
      body: item.body,
    });
    if (cluster.isNew) clustersNew++;
    else clustersJoined++;
  }

  return {
    source_key: source.sourceKey,
    name: source.name,
    ok: true,
    fetched: items.length,
    inserted,
    skipped_dup: skipped,
    clusters_new: clustersNew,
    clusters_joined: clustersJoined,
  };
}

/**
 * Сбор RSS + дедуп. Падение одного источника не роняет весь прогон.
 * Fetch — параллельно; запись/кластеризация — последовательно (идемпотентность + корректный дедуп).
 * dryRun: без записи raw_items / обновления sources.
 */
export async function runFootballNews(
  options: RunFootballNewsOptions = {},
): Promise<FootballNewsResult> {
  const config = options.config ?? loadConfig();
  const db = options.db ?? getDb();
  const dryRun = Boolean(options.dryRun);
  const fetchFn = options.fetchFn ?? fetch;
  const log = getLogger("football-news");

  const sources = syncRssSources(db, config);
  log.info({ count: sources.length, dryRun }, "synced rss sources");

  const fetched = await mapPool(
    sources,
    config.rate_limits.rss_concurrent,
    (source) => fetchSourceItems(source, { config, fetchFn }),
  );

  const dryMemory: DryMemoryItem[] = [];
  const nextDryId = { n: 1_000_000 };

  if (dryRun) {
    const recent = db
      .prepare(
        `SELECT id, cluster_id, embedding, title, substr(body,1,240) AS body FROM raw_items
         WHERE embedding IS NOT NULL
           AND fetched_at >= datetime('now', '-7 days')
         ORDER BY id DESC LIMIT 2000`,
      )
      .all() as {
      id: number;
      cluster_id: number | null;
      embedding: Buffer;
      title: string;
      body: string | null;
    }[];
    for (const r of recent) {
      dryMemory.push({
        id: r.id,
        clusterId: r.cluster_id ?? r.id,
        embedding: bufferToFloat32(r.embedding),
        title: r.title,
        body: r.body,
      });
    }
  }

  const results: SourceRunResult[] = [];

  for (const batch of fetched) {
    if (batch.error) {
      if (!dryRun) {
        markSourceFetched(db, batch.source.id, false, batch.error);
      }
      results.push({
        source_key: batch.source.sourceKey,
        name: batch.source.name,
        ok: false,
        fetched: 0,
        inserted: 0,
        skipped_dup: 0,
        clusters_new: 0,
        clusters_joined: 0,
        error: batch.error,
      });
      continue;
    }

    const result = ingestItems(batch.source, batch.items, {
      config,
      db,
      dryRun,
      dryMemory,
      nextDryId,
    });
    if (!dryRun) {
      markSourceFetched(db, batch.source.id, true);
    }
    results.push(result);
    log.info(
      {
        source: result.source_key,
        fetched: result.fetched,
        inserted: result.inserted,
        skipped: result.skipped_dup,
        dryRun,
      },
      "rss source done",
    );
  }

  let reclusterMerges = 0;
  if (!dryRun && options.recluster !== false) {
    const rc = reclusterRecent(db, dedupParams(config), 5);
    reclusterMerges = rc.merges;
    if (rc.merges > 0) {
      log.info(rc, "recluster merged near-duplicates");
    }
  }

  const summary: FootballNewsResult = {
    dry_run: dryRun,
    inserted: results.reduce((s, r) => s + r.inserted, 0),
    skipped_dup: results.reduce((s, r) => s + r.skipped_dup, 0),
    clusters_new: results.reduce((s, r) => s + r.clusters_new, 0),
    clusters_joined: results.reduce((s, r) => s + r.clusters_joined, 0),
    recluster_merges: reclusterMerges,
    sources: results,
  };

  log.info(summary, "football-news done");
  return summary;
}

export { embedText, buildEmbedInput, normalizeText, contentTokens, jaccardTokens, overlapScore } from "./embed.js";
export { parseRssFeed } from "./rss.js";
export { pickClusterAmong, reclusterRecent, isNearDuplicate, titleJaccardScore } from "./cluster.js";
