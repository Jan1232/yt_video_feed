import { mkdirSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { loadConfig, PROJECT_ROOT } from "../config.js";
import { getLogger } from "../logger.js";

const MIGRATIONS_DIR = resolve(PROJECT_ROOT, "migrations");

let dbInstance: Database.Database | null = null;

export function getDb(dbPath?: string): Database.Database {
  if (dbInstance) return dbInstance;

  const config = loadConfig();
  const path = dbPath ?? config.paths.db_path;
  mkdirSync(dirname(path), { recursive: true });

  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  dbInstance = db;
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/** Для тестов — отдельная in-memory / temp БД. */
export function openDb(path: string): Database.Database {
  closeDb();
  return getDb(path);
}

export function listMigrationFiles(): string[] {
  if (!existsSync(MIGRATIONS_DIR)) return [];
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith(".sql"))
    .sort();
}

export function migrate(dbPath?: string): { applied: string[]; skipped: string[] } {
  const log = getLogger("migrate");
  const db = getDb(dbPath);

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const appliedRows = db.prepare("SELECT version FROM schema_migrations").all() as { version: string }[];
  const appliedSet = new Set(appliedRows.map((r) => r.version));

  const applied: string[] = [];
  const skipped: string[] = [];

  const files = listMigrationFiles();
  const run = db.transaction((file: string, sql: string) => {
    db.exec(sql);
    db.prepare("INSERT INTO schema_migrations (version) VALUES (?)").run(file);
  });

  for (const file of files) {
    if (appliedSet.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    run(file, sql);
    applied.push(file);
    log.info({ file }, "migration applied");
  }

  return { applied, skipped };
}

export function getMigrationStatus(dbPath?: string): { version: string; applied_at: string }[] {
  const db = getDb(dbPath);
  try {
    return db
      .prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version")
      .all() as { version: string; applied_at: string }[];
  } catch {
    return [];
  }
}

/** Старт/финиш job_runs — для cron и CLI. */
export function startJobRun(jobName: string, meta?: unknown): number {
  const db = getDb();
  const result = db
    .prepare(
      `INSERT INTO job_runs (job_name, status, meta_json) VALUES (?, 'running', ?)`,
    )
    .run(jobName, meta ? JSON.stringify(meta) : null);
  return Number(result.lastInsertRowid);
}

export function finishJobRun(
  id: number,
  status: "success" | "failed",
  error?: string,
  meta?: unknown,
): void {
  const db = getDb();
  db.prepare(
    `UPDATE job_runs
     SET finished_at = datetime('now'), status = ?, error = ?,
         meta_json = COALESCE(?, meta_json)
     WHERE id = ?`,
  ).run(status, error ?? null, meta ? JSON.stringify(meta) : null, id);
}
