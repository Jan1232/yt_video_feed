import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import "dotenv/config";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = resolve(__dirname, "..");

const RssSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  url: z.string().url(),
  enabled: z.boolean().default(true),
});

const TgSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  username: z.string().nullable().optional(),
  enabled: z.boolean().default(false),
});

const ApiSourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  provider: z.enum(["api-football", "football-data"]),
  enabled: z.boolean().default(false),
  leagues: z.array(z.number()).optional(),
});

const ConfigSchema = z.object({
  app: z.object({
    name: z.string(),
    channel_name: z.string(),
    channel_handle: z.string(),
    timezone: z.string(),
  }),
  paths: z.object({
    data_dir: z.string(),
    db_path: z.string(),
    log_dir: z.string(),
    channel_bible: z.string(),
    secrets_dir: z.string(),
  }),
  logging: z.object({
    level: z.string().default("info"),
    rotate: z
      .object({
        frequency: z.string(),
        max_files: z.number(),
      })
      .optional(),
  }),
  football_news: z.object({
    cron: z.string(),
    request_timeout_ms: z.number(),
    max_retries: z.number(),
    retry_base_ms: z.number(),
    source_unavailable_alert_hours: z.number(),
    api_cache_ttl_seconds: z.number(),
    dedup: z.object({
      similarity_threshold: z.number(),
  soft_similarity: z.number().default(0.62),
  title_jaccard: z.number().default(0.25),
      embedding_text_chars: z.number(),
    }),
    sources: z.object({
      rss: z.array(RssSourceSchema),
      telegram: z.array(TgSourceSchema).default([]),
      api: z.array(ApiSourceSchema).default([]),
      transfermarkt: z
        .array(
          z.object({
            id: z.string(),
            name: z.string(),
            enabled: z.boolean(),
            note: z.string().optional(),
          }),
        )
        .default([]),
      x_twitter: z.object({
        enabled: z.boolean(),
        query: z.string().optional(),
        max_results: z.number().optional(),
      }),
    }),
  }),
  topic_scoring: z.object({
    stale_hours: z.number(),
    top_n: z.number(),
    weights: z.object({
      hook: z.number(),
      freshness: z.number(),
      reach: z.number(),
      controversy: z.number(),
      footage: z.number(),
      saturation: z.number(),
    }),
    high_reach: z.object({
      clubs: z.array(z.string()),
      national_teams: z.array(z.string()),
    }),
  }),
  script_writer: z.object({
    duration_sec_min: z.number(),
    duration_sec_max: z.number(),
    hook_max_words: z.number(),
    cta_not_before_last_sec: z.number(),
    title_variants: z.number(),
    title_max_chars: z.number(),
    description_key_chars: z.number(),
  }),
  footage_scout: z
    .object({
      enabled: z.boolean().default(true),
      max_candidates: z.number().default(8),
      max_per_query: z.number().default(5),
      /** Полный дневной лимит Google (обычно 10000). */
      daily_quota_units: z.number().default(10_000),
      /** Запас: 0.4 = тратим макс. 60% квоты. */
      safety_margin: z.number().min(0).max(0.9).default(0.4),
      /** Макс. search.list за один прогон темы. */
      max_api_searches_per_run: z.number().default(3),
      /** Мин. пауза между API-вызовами, мс. */
      min_interval_ms: z.number().default(2500),
      /** Порог косинуса тема↔кандидат (e5-small). Калибровка 2026-07-30: F1≈0.79 @ 0.84 */
      rel_threshold: z.number().min(0.5).max(0.95).default(0.84),
    })
    .default({
      enabled: true,
      max_candidates: 8,
      max_per_query: 5,
      daily_quota_units: 10_000,
      safety_margin: 0.4,
      max_api_searches_per_run: 3,
      min_interval_ms: 2500,
      rel_threshold: 0.84,
    }),
  yt_analytics: z.object({
    collect_cron: z.string(),
    insights_cron: z.string(),
    min_videos_for_insights: z.number(),
    snapshots: z.array(
      z.object({
        hours: z.number(),
        label: z.enum(["24h", "48h", "7d"]),
      }),
    ),
  }),
  llm: z.object({
    filter_model: z.string(),
    strong_model: z.string(),
    max_tokens_filter: z.number(),
    max_tokens_strong: z.number(),
    daily_cost_summary_hour: z.number(),
    request_timeout_ms: z.number().default(120_000),
  }),
  telegram: z.object({
    use_openclaw: z.boolean(),
  }),
  rate_limits: z.object({
    llm_rpm: z.number(),
    youtube_qpm: z.number(),
    rss_concurrent: z.number(),
  }),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

function loadYaml(path: string): unknown {
  if (!existsSync(path)) return {};
  return parseYaml(readFileSync(path, "utf8")) ?? {};
}

function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v && typeof v === "object" && !Array.isArray(v) && typeof out[k] === "object" && out[k] && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function resolvePath(p: string): string {
  return resolve(PROJECT_ROOT, p);
}

let cached: AppConfig | null = null;

export function loadConfig(force = false): AppConfig {
  if (cached && !force) return cached;

  const defaultPath = resolve(PROJECT_ROOT, "config/default.yaml");
  const localPath = resolve(PROJECT_ROOT, "config/local.yaml");
  const merged = deepMerge(
    loadYaml(defaultPath) as Record<string, unknown>,
    loadYaml(localPath) as Record<string, unknown>,
  );

  const parsed = ConfigSchema.parse(merged);

  // Env overrides
  if (process.env.LOG_LEVEL) parsed.logging.level = process.env.LOG_LEVEL;
  if (process.env.DB_PATH) parsed.paths.db_path = process.env.DB_PATH;
  if (process.env.DATA_DIR) parsed.paths.data_dir = process.env.DATA_DIR;
  if (process.env.LOG_DIR) parsed.paths.log_dir = process.env.LOG_DIR;
  if (process.env.LLM_FILTER_MODEL) parsed.llm.filter_model = process.env.LLM_FILTER_MODEL;
  if (process.env.LLM_STRONG_MODEL) parsed.llm.strong_model = process.env.LLM_STRONG_MODEL;

  parsed.paths.data_dir = resolvePath(parsed.paths.data_dir);
  parsed.paths.db_path = resolvePath(parsed.paths.db_path);
  parsed.paths.log_dir = resolvePath(parsed.paths.log_dir);
  parsed.paths.channel_bible = resolvePath(parsed.paths.channel_bible);
  parsed.paths.secrets_dir = resolvePath(parsed.paths.secrets_dir);

  cached = parsed;
  return cached;
}

export function getEnv() {
  const gatewayTokenFile = "/root/.openclaw/gateway.token";
  let gatewayTokenFromFile = "";
  try {
    if (existsSync(gatewayTokenFile)) {
      gatewayTokenFromFile = readFileSync(gatewayTokenFile, "utf8").trim();
    }
  } catch {
    gatewayTokenFromFile = "";
  }

  const openclawApiKey =
    process.env.OPENCLAW_API_KEY ||
    process.env.OPENCLAW_GATEWAY_TOKEN ||
    gatewayTokenFromFile;

  let baseUrl = (process.env.OPENCLAW_BASE_URL || "http://127.0.0.1:18789/v1").replace(/\/$/, "");
  if (!baseUrl.endsWith("/v1")) {
    baseUrl = `${baseUrl}/v1`;
  }

  return {
    nodeEnv: process.env.NODE_ENV ?? "development",
    openclawBaseUrl: baseUrl,
    openclawApiKey,
    openclawModel: process.env.OPENCLAW_MODEL || "openclaw/default",
    openclawProxyUrl: process.env.OPENCLAW_PROXY_URL || "http://127.0.0.1:10809",
    httpProxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "",
    telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
    telegramChatId: process.env.TELEGRAM_CHAT_ID ?? "",
    openclawGatewayUrl: process.env.OPENCLAW_GATEWAY_URL ?? "http://127.0.0.1:18789",
    openclawGatewayToken: openclawApiKey,
    apiFootballKey: process.env.API_FOOTBALL_KEY ?? "",
    footballDataKey: process.env.FOOTBALL_DATA_KEY ?? "",
    youtubeApiKey: process.env.YOUTUBE_API_KEY ?? "",
    youtubeOauthTokensPath:
      process.env.YOUTUBE_OAUTH_TOKENS_PATH ?? resolve(PROJECT_ROOT, "secrets/youtube-oauth.json"),
    googleClientId: process.env.GOOGLE_CLIENT_ID ?? "",
    googleClientSecret: process.env.GOOGLE_CLIENT_SECRET ?? "",
    xBearerToken: process.env.X_BEARER_TOKEN ?? "",
    telegramApiId: process.env.TELEGRAM_API_ID ?? "",
    telegramApiHash: process.env.TELEGRAM_API_HASH ?? "",
    telegramSession: process.env.TELEGRAM_SESSION ?? "",
  };
}
