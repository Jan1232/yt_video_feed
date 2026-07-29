/**
 * Поиск видео YouTube: Data API (с квотой) → HTML scrape → DDG.
 */

import { google } from "googleapis";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { getEnv, loadConfig } from "../../config.js";
import { getLogger } from "../../logger.js";
import { duckDuckGoSearch } from "../script-desk/search.js";
import {
  YT_COST,
  blockYtQuotaForToday,
  canSpendYt,
  getYtQuotaStatus,
  isQuotaExceededError,
  maxApiSearchesThisRun,
  recordYtSpend,
  throttleYtApi,
  type YtQuotaConfig,
} from "./quota.js";

export interface RawYtHit {
  videoId: string;
  url: string;
  title: string;
  channelTitle: string;
  channelId: string;
  publishedAt: string | null;
  description: string;
  queryUsed: string;
  source: "youtube_api" | "youtube_html" | "ddg";
}

function dispatcher() {
  const env = getEnv();
  const proxyUrl = env.openclawProxyUrl || env.httpProxy || "http://127.0.0.1:10809";
  return new ProxyAgent(proxyUrl);
}

function extractVideoId(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.hostname.includes("youtu.be")) {
      const id = u.pathname.replace(/^\//, "").slice(0, 11);
      return id.length === 11 ? id : null;
    }
    if (u.hostname.includes("youtube.com")) {
      const v = u.searchParams.get("v");
      if (v && v.length === 11) return v;
      const m = u.pathname.match(/\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
      if (m) return m[1]!;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function decodeYtJsonString(s: string): string {
  return s
    .replace(/\\u0026/g, "&")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
}

function quotaCfgFromApp(): YtQuotaConfig {
  const fs = loadConfig().footage_scout;
  return {
    dailyQuotaUnits: fs?.daily_quota_units,
    safetyMargin: fs?.safety_margin,
    maxApiSearchesPerRun: fs?.max_api_searches_per_run,
    minIntervalMs: fs?.min_interval_ms,
  };
}

export async function youtubeApiSearch(
  query: string,
  maxResults = 5,
  quotaCfg?: YtQuotaConfig,
): Promise<RawYtHit[]> {
  const log = getLogger("footage-scout");
  const key = getEnv().youtubeApiKey;
  if (!key) return [];

  const cfg = quotaCfg ?? quotaCfgFromApp();
  if (!canSpendYt(YT_COST.search, cfg)) {
    log.info({ query, status: getYtQuotaStatus(cfg) }, "yt search skipped — quota budget");
    return [];
  }

  try {
    await throttleYtApi(cfg);
    const yt = google.youtube({ version: "v3", auth: key });
    const res = await yt.search.list({
      part: ["snippet"],
      q: query,
      type: ["video"],
      maxResults,
      order: "relevance",
      relevanceLanguage: "ru",
      safeSearch: "none",
    });
    recordYtSpend(YT_COST.search, "search");
    const items = res.data.items ?? [];
    const hits: RawYtHit[] = [];
    for (const it of items) {
      const videoId = it.id?.videoId;
      if (!videoId) continue;
      const sn = it.snippet;
      hits.push({
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: sn?.title ?? videoId,
        channelTitle: sn?.channelTitle ?? "",
        channelId: sn?.channelId ?? "",
        publishedAt: sn?.publishedAt ?? null,
        description: (sn?.description ?? "").slice(0, 800),
        queryUsed: query,
        source: "youtube_api",
      });
    }
    log.info({ query, hits: hits.length }, "youtube api search ok");
    return hits;
  } catch (err) {
    if (isQuotaExceededError(err)) {
      blockYtQuotaForToday("search.list quotaExceeded");
    }
    log.warn({ err, query }, "youtube api search fail");
    return [];
  }
}

export interface YtVideoMeta {
  durationSec: number;
  tags: string[];
  viewCount: number;
  likeCount: number;
  hasCaptions: boolean;
}

/** Метаданные пачкой: videos.list = 1 unit на до 50 id (длительность + теги + stats). */
export async function fetchVideoMeta(
  videoIds: string[],
  quotaCfg?: YtQuotaConfig,
): Promise<Map<string, YtVideoMeta>> {
  const out = new Map<string, YtVideoMeta>();
  const key = getEnv().youtubeApiKey;
  if (!key || videoIds.length === 0) return out;

  const cfg = quotaCfg ?? quotaCfgFromApp();
  if (!canSpendYt(YT_COST.videosList, cfg)) {
    getLogger("footage-scout").info("videos.list skipped — quota budget");
    return out;
  }
  try {
    await throttleYtApi(cfg);
    const yt = google.youtube({ version: "v3", auth: key });
    const res = await yt.videos.list({
      part: ["contentDetails", "snippet", "statistics"],
      id: videoIds.slice(0, 50),
    });
    recordYtSpend(YT_COST.videosList, "videosList");
    for (const it of res.data.items ?? []) {
      const id = it.id;
      if (!id) continue;
      out.set(id, {
        durationSec: parseIso8601Duration(it.contentDetails?.duration ?? ""),
        tags: it.snippet?.tags ?? [],
        viewCount: Number(it.statistics?.viewCount ?? 0),
        likeCount: Number(it.statistics?.likeCount ?? 0),
        hasCaptions: it.contentDetails?.caption === "true",
      });
    }
  } catch (err) {
    if (isQuotaExceededError(err)) blockYtQuotaForToday("videos.list quotaExceeded");
    getLogger("footage-scout").warn({ err }, "videos.list meta fail");
  }
  return out;
}

/** Обратная совместимость: только длительности. */
export async function fetchDurations(
  videoIds: string[],
  quotaCfg?: YtQuotaConfig,
): Promise<Map<string, number>> {
  const meta = await fetchVideoMeta(videoIds, quotaCfg);
  const out = new Map<string, number>();
  for (const [k, v] of meta) out.set(k, v.durationSec);
  return out;
}

function parseIso8601Duration(iso: string): number {
  const m = iso.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  if (!m) return 0;
  return (
    (parseInt(m[1] ?? "0", 10) || 0) * 3600 +
    (parseInt(m[2] ?? "0", 10) || 0) * 60 +
    (parseInt(m[3] ?? "0", 10) || 0)
  );
}

export async function youtubeHtmlSearch(
  query: string,
  limit = 5,
): Promise<RawYtHit[]> {
  const log = getLogger("footage-scout");
  const url =
    "https://www.youtube.com/results?search_query=" + encodeURIComponent(query) + "&hl=en";
  try {
    const res = await undiciFetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
        Accept: "text/html",
      },
      dispatcher: dispatcher(),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      log.warn({ query, status: res.status }, "youtube html http fail");
      return [];
    }
    const html = await res.text();
    const hits: RawYtHit[] = [];
    const seen = new Set<string>();

    const blockRe =
      /"videoRenderer":\{"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]*?"title":\{"runs":\[\{"text":"([^"]+)"[\s\S]*?(?:"ownerText"|"longBylineText"):\{"runs":\[\{"text":"([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(html)) !== null && hits.length < limit) {
      const videoId = m[1]!;
      if (seen.has(videoId)) continue;
      seen.add(videoId);
      hits.push({
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: decodeYtJsonString(m[2] ?? videoId),
        channelTitle: decodeYtJsonString(m[3] ?? ""),
        channelId: "",
        publishedAt: null,
        description: "",
        queryUsed: query,
        source: "youtube_html",
      });
    }

    if (hits.length === 0) {
      const simple = /"videoId":"([a-zA-Z0-9_-]{11})"[\s\S]{0,400}?"text":"([^"]{8,120})"/g;
      while ((m = simple.exec(html)) !== null && hits.length < limit) {
        const videoId = m[1]!;
        const title = decodeYtJsonString(m[2] ?? "");
        if (seen.has(videoId)) continue;
        if (/^(Watch later|Share|Download|Add to)/i.test(title)) continue;
        seen.add(videoId);
        hits.push({
          videoId,
          url: `https://www.youtube.com/watch?v=${videoId}`,
          title,
          channelTitle: "",
          channelId: "",
          publishedAt: null,
          description: "",
          queryUsed: query,
          source: "youtube_html",
        });
      }
    }

    log.info({ query, hits: hits.length }, "youtube html search ok");
    return hits;
  } catch (err) {
    log.warn({ err, query }, "youtube html search error");
    return [];
  }
}

export async function ddgYoutubeSearch(
  query: string,
  limit = 5,
): Promise<RawYtHit[]> {
  const variants = [`site:youtube.com ${query}`, `${query} youtube`];
  const out: RawYtHit[] = [];
  const seen = new Set<string>();
  for (const q of variants) {
    const hits = await duckDuckGoSearch(q, limit);
    for (const h of hits) {
      const videoId = extractVideoId(h.url);
      if (!videoId || seen.has(videoId)) continue;
      seen.add(videoId);
      out.push({
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        title: h.title,
        channelTitle: "",
        channelId: "",
        publishedAt: null,
        description: h.snippet,
        queryUsed: query,
        source: "ddg",
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Смешанный поиск: первые N запросов через API (в рамках бюджета),
 * остальные — HTML/DDG без квоты.
 */
export async function searchYoutubeVideos(
  queries: string[],
  opts?: { maxPerQuery?: number; maxTotal?: number; quotaCfg?: YtQuotaConfig },
): Promise<RawYtHit[]> {
  const log = getLogger("footage-scout");
  const maxPer = opts?.maxPerQuery ?? 5;
  const maxTotal = opts?.maxTotal ?? 20;
  const cfg = opts?.quotaCfg ?? quotaCfgFromApp();
  const byId = new Map<string, RawYtHit>();
  const hasKey = Boolean(getEnv().youtubeApiKey);

  let apiLeft = hasKey ? maxApiSearchesThisRun(cfg) : 0;
  const status = getYtQuotaStatus(cfg);
  log.info(
    {
      apiLeft,
      quotaUsed: status.used,
      quotaBudget: status.budget,
      quotaPct: status.pctUsed,
      blocked: status.blocked,
    },
    "yt search plan",
  );

  for (const q of queries) {
    if (byId.size >= maxTotal) break;
    let batch: RawYtHit[] = [];

    if (apiLeft > 0 && canSpendYt(YT_COST.search, cfg)) {
      const before = getYtQuotaStatus(cfg).searches;
      batch = await youtubeApiSearch(q, maxPer, cfg);
      const after = getYtQuotaStatus(cfg).searches;
      if (after > before) {
        apiLeft -= 1;
      } else if (!canSpendYt(YT_COST.search, cfg)) {
        apiLeft = 0;
      } else {
        // сбой без списания — не жжём весь run, но этот слот считаем использованным
        apiLeft -= 1;
      }
    }

    if (batch.length === 0) batch = await youtubeHtmlSearch(q, maxPer);
    if (batch.length === 0) batch = await ddgYoutubeSearch(q, maxPer);

    for (const h of batch) {
      if (!byId.has(h.videoId)) byId.set(h.videoId, h);
    }
    await new Promise((r) =>
      setTimeout(r, batch.some((h) => h.source === "youtube_api") ? 200 : 350),
    );
  }

  return [...byId.values()].slice(0, maxTotal);
}
