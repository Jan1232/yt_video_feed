import type Database from "better-sqlite3";
import type { AppConfig } from "../../config.js";
import { getLogger } from "../../logger.js";

export interface SyncedSource {
  id: number;
  sourceKey: string;
  name: string;
  url: string;
}

/** Синхронизирует enabled RSS-источники из конфига в таблицу sources. */
export function syncRssSources(db: Database.Database, config: AppConfig): SyncedSource[] {
  const log = getLogger("football-news.sources");
  const upsert = db.prepare(`
    INSERT INTO sources (source_key, type, name, url, config_json, active)
    VALUES (@source_key, 'rss', @name, @url, @config_json, @active)
    ON CONFLICT(source_key) DO UPDATE SET
      name = excluded.name,
      url = excluded.url,
      config_json = excluded.config_json,
      active = excluded.active
  `);

  const select = db.prepare(
    `SELECT id, source_key, name, url FROM sources WHERE source_key = ? AND type = 'rss'`,
  );

  const synced: SyncedSource[] = [];

  for (const src of config.football_news.sources.rss) {
    upsert.run({
      source_key: src.id,
      name: src.name,
      url: src.url,
      config_json: JSON.stringify({ enabled: src.enabled }),
      active: src.enabled ? 1 : 0,
    });

    if (!src.enabled) {
      log.info({ source: src.id }, "rss source disabled, skipped");
      continue;
    }

    const row = select.get(src.id) as {
      id: number;
      source_key: string;
      name: string;
      url: string;
    };
    synced.push({
      id: row.id,
      sourceKey: row.source_key,
      name: row.name,
      url: row.url,
    });
  }

  // Деактивируем RSS, которых больше нет в конфиге
  const keys = config.football_news.sources.rss.map((s) => s.id);
  if (keys.length > 0) {
    const placeholders = keys.map(() => "?").join(",");
    db.prepare(
      `UPDATE sources SET active = 0
       WHERE type = 'rss' AND source_key NOT IN (${placeholders})`,
    ).run(...keys);
  }

  return synced;
}

export function markSourceFetched(
  db: Database.Database,
  sourceId: number,
  ok: boolean,
  error?: string,
): void {
  if (ok) {
    db.prepare(
      `UPDATE sources
       SET last_fetched_at = datetime('now'),
           last_success_at = datetime('now'),
           last_error = NULL
       WHERE id = ?`,
    ).run(sourceId);
  } else {
    db.prepare(
      `UPDATE sources
       SET last_fetched_at = datetime('now'),
           last_error = ?
       WHERE id = ?`,
    ).run(error ?? "unknown error", sourceId);
  }
}
