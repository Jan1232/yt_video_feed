/**
 * Учёт квоты YouTube Data API v3 — никогда не выходим за безопасный дневной бюджет.
 *
 * Бесплатный лимит Google: 10_000 units/день (Pacific Time, примерно).
 * search.list = 100u, videos.list = 1u.
 * Мы тратим не больше (daily_quota * (1 - safety_margin)).
 */

import type Database from "better-sqlite3";
import { getDb } from "../../db/index.js";
import { getLogger } from "../../logger.js";

/** Стоимость операций (официальные units Google). */
export const YT_COST = {
  search: 100,
  videosList: 1,
} as const;

export interface YtQuotaConfig {
  /** Полный дневной лимит Google (по умолчанию 10000). */
  dailyQuotaUnits?: number;
  /** Доля «не трогаем» — запас. 0.4 = тратим максимум 60%. */
  safetyMargin?: number;
  /** Макс. search.list за один прогон footage. */
  maxApiSearchesPerRun?: number;
  /** Мин. интервал между API-вызовами, мс (поверх qpm). */
  minIntervalMs?: number;
}

const DEFAULTS = {
  dailyQuotaUnits: 10_000,
  safetyMargin: 0.4, // бюджет = 6000u/день
  maxApiSearchesPerRun: 3,
  minIntervalMs: 2_500, // ~24 вызова/мин max, мягче youtube_qpm:30
};

function todayKey(): string {
  // Google сбрасывает квоту по Pacific — для простоты считаем по UTC-дате + буфер
  return new Date().toISOString().slice(0, 10);
}

function cacheKey(): string {
  return `yt_quota:${todayKey()}`;
}

interface QuotaState {
  date: string;
  used: number;
  blocked: boolean;
  lastCallAt: number;
  searches: number;
  videosLists: number;
}

function loadState(db: Database.Database): QuotaState {
  const key = cacheKey();
  const row = db.prepare(`SELECT body FROM api_cache WHERE cache_key = ?`).get(key) as
    | { body: string }
    | undefined;
  if (!row) {
    return {
      date: todayKey(),
      used: 0,
      blocked: false,
      lastCallAt: 0,
      searches: 0,
      videosLists: 0,
    };
  }
  try {
    const s = JSON.parse(row.body) as QuotaState;
    if (s.date !== todayKey()) {
      return {
        date: todayKey(),
        used: 0,
        blocked: false,
        lastCallAt: 0,
        searches: 0,
        videosLists: 0,
      };
    }
    return s;
  } catch {
    return {
      date: todayKey(),
      used: 0,
      blocked: false,
      lastCallAt: 0,
      searches: 0,
      videosLists: 0,
    };
  }
}

function saveState(db: Database.Database, state: QuotaState): void {
  const expires = new Date(Date.now() + 48 * 3600_000).toISOString();
  db.prepare(
    `INSERT INTO api_cache (cache_key, body, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(cache_key) DO UPDATE SET body = excluded.body, expires_at = excluded.expires_at`,
  ).run(cacheKey(), JSON.stringify(state), expires);
}

export function getYtBudget(cfg?: YtQuotaConfig): number {
  const daily = cfg?.dailyQuotaUnits ?? DEFAULTS.dailyQuotaUnits;
  const margin = cfg?.safetyMargin ?? DEFAULTS.safetyMargin;
  return Math.floor(daily * (1 - margin));
}

export function getYtQuotaStatus(cfg?: YtQuotaConfig, db: Database.Database = getDb()) {
  const state = loadState(db);
  const budget = getYtBudget(cfg);
  const remaining = Math.max(0, budget - state.used);
  return {
    date: state.date,
    used: state.used,
    budget,
    remaining,
    blocked: state.blocked,
    searches: state.searches,
    videosLists: state.videosLists,
    pctUsed: budget > 0 ? Math.round((state.used / budget) * 100) : 100,
  };
}

/** Можно ли потратить `cost` units прямо сейчас. */
export function canSpendYt(
  cost: number,
  cfg?: YtQuotaConfig,
  db: Database.Database = getDb(),
): boolean {
  const state = loadState(db);
  if (state.blocked) return false;
  const budget = getYtBudget(cfg);
  return state.used + cost <= budget;
}

/** Зарезервировать/списать units после успешного вызова. */
export function recordYtSpend(
  cost: number,
  kind: "search" | "videosList",
  db: Database.Database = getDb(),
): void {
  const state = loadState(db);
  state.used += cost;
  state.lastCallAt = Date.now();
  if (kind === "search") state.searches += 1;
  else state.videosLists += 1;
  saveState(db, state);
  getLogger("yt-quota").info(
    {
      used: state.used,
      budget: getYtBudget(),
      kind,
      cost,
      searches: state.searches,
    },
    "yt quota spend",
  );
}

/** Soft-block до конца «дня» при 403 quotaExceeded. */
export function blockYtQuotaForToday(reason: string, db: Database.Database = getDb()): void {
  const state = loadState(db);
  state.blocked = true;
  saveState(db, state);
  getLogger("yt-quota").warn({ reason, used: state.used }, "yt quota blocked for today");
}

export function isQuotaExceededError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const any = err as { code?: number; errors?: Array<{ reason?: string }> };
  if (any?.code === 403) return true;
  if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i.test(msg)) return true;
  if (any?.errors?.some((e) => /quota|rateLimit/i.test(e.reason ?? ""))) return true;
  return false;
}

/** Пауза между вызовами (qpm). */
export async function throttleYtApi(cfg?: YtQuotaConfig, db: Database.Database = getDb()): Promise<void> {
  const state = loadState(db);
  const minInterval = cfg?.minIntervalMs ?? DEFAULTS.minIntervalMs;
  const wait = state.lastCallAt + minInterval - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

export function maxApiSearchesThisRun(
  cfg?: YtQuotaConfig,
  db: Database.Database = getDb(),
): number {
  const perRun = cfg?.maxApiSearchesPerRun ?? DEFAULTS.maxApiSearchesPerRun;
  const status = getYtQuotaStatus(cfg, db);
  const byBudget = Math.floor(status.remaining / YT_COST.search);
  return Math.max(0, Math.min(perRun, byBudget));
}
