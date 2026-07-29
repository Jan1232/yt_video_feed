#!/usr/bin/env node
import { Command } from "commander";
import { existsSync, mkdirSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, getEnv, PROJECT_ROOT } from "./config.js";
import { getLogger, ensureLogDir } from "./logger.js";
import {
  closeDb,
  getDb,
  getMigrationStatus,
  migrate,
  startJobRun,
  finishJobRun,
} from "./db/index.js";
import {
  runFootballNews,
  runTopicScoring,
  runScriptWriter,
  runYtAnalyticsCollect,
  runYtAnalyticsInsights,
  registerVideo,
} from "./modules/stubs.js";
import { llmPing } from "./llm/client.js";
import { telegramPing } from "./telegram/client.js";
import { runTelegramListener } from "./telegram/listen.js";
import {
  exchangeAuthCode,
  getAuthUrl,
  oauthStatus,
} from "./modules/yt-analytics/oauth.js";

const program = new Command();

program
  .name("yt-bot")
  .description("Контент-помощник для YouTube-канала «ВСЕ НА ФУТБОЛ»")
  .version("0.1.0");

program
  .command("migrate")
  .description("Применить SQL-миграции")
  .action(() => {
    ensureLogDir();
    const log = getLogger("cli");
    const result = migrate();
    log.info(result, "migrate done");
    console.log(JSON.stringify(result, null, 2));
    closeDb();
  });

program
  .command("status")
  .description("Состояние БД, миграций и последних job_runs")
  .action(() => {
    ensureLogDir();
    const config = loadConfig();
    const env = getEnv();

    let migrations: { version: string; applied_at: string }[] = [];
    let counts: Record<string, number> = {};
    let recentJobs: unknown[] = [];

    if (existsSync(config.paths.db_path)) {
      const db = getDb();
      migrations = getMigrationStatus();
      const tables = [
        "sources",
        "raw_items",
        "topics",
        "content_packs",
        "videos",
        "metrics",
        "insights",
        "llm_usage",
      ];
      for (const t of tables) {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number };
          counts[t] = row.c;
        } catch {
          counts[t] = -1;
        }
      }
      try {
        recentJobs = db
          .prepare(
            `SELECT id, job_name, status, started_at, finished_at, error
             FROM job_runs ORDER BY id DESC LIMIT 10`,
          )
          .all();
      } catch {
        recentJobs = [];
      }
    }

    const status = {
      project_root: PROJECT_ROOT,
      db_path: config.paths.db_path,
      db_exists: existsSync(config.paths.db_path),
      channel_bible: config.paths.channel_bible,
      channel_bible_exists: existsSync(config.paths.channel_bible),
      env: {
        has_openclaw: Boolean(env.openclawApiKey),
        openclaw_base: env.openclawBaseUrl,
        has_telegram_bot: Boolean(env.telegramBotToken),
        telegram_chat_id: env.telegramChatId || null,
        has_youtube_key: Boolean(env.youtubeApiKey),
        youtube_oauth: oauthStatus(),
        has_api_football: Boolean(env.apiFootballKey),
        x_twitter_configured: Boolean(env.xBearerToken),
        node: process.version,
      },
      scoring_weights: config.topic_scoring.weights,
      migrations,
      counts,
      recent_jobs: recentJobs,
    };

    console.log(JSON.stringify(status, null, 2));
    closeDb();
  });

program
  .command("init")
  .description("Создать data/, secrets/, .env из примера, применить миграции")
  .action(() => {
    ensureLogDir();
    const config = loadConfig();
    mkdirSync(config.paths.data_dir, { recursive: true });
    mkdirSync(config.paths.secrets_dir, { recursive: true });
    mkdirSync(config.paths.log_dir, { recursive: true });

    const envPath = resolve(PROJECT_ROOT, ".env");
    const example = resolve(PROJECT_ROOT, ".env.example");
    if (!existsSync(envPath) && existsSync(example)) {
      copyFileSync(example, envPath);
      console.log("Created .env from .env.example — заполните ключи и chmod 600 .env");
    }

    const result = migrate();
    console.log("Migrations:", JSON.stringify(result));
    console.log("Ready. Next: заполните channel-bible и .env, затем football-news.");
    closeDb();
  });

async function runJob(
  name: string,
  fn: () => Promise<unknown>,
): Promise<void> {
  ensureLogDir();
  const log = getLogger(name);
  // migrate first if needed
  migrate();
  const runId = startJobRun(name);
  try {
    const result = await fn();
    finishJobRun(runId, "success", undefined, result);
    log.info({ result }, `${name} ok`);
    console.log(JSON.stringify({ ok: true, result }, null, 2));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    finishJobRun(runId, "failed", message);
    log.error({ err }, `${name} failed`);
    console.error(JSON.stringify({ ok: false, error: message }, null, 2));
    process.exitCode = 1;
  } finally {
    closeDb();
  }
}

program
  .command("llm-ping")
  .description("Проверка OpenClaw → ChatGPT (короткий PONG)")
  .action(async () => {
    await runJob("llm-ping", async () => llmPing());
  });

program
  .command("tg-ping")
  .description("Проверка Telegram Bot API (нужен /start боту)")
  .action(async () => {
    await runJob("tg-ping", async () => telegramPing());
  });

program
  .command("tg-listen")
  .description("Long-poll кнопок + фидбек владельца (не параллельно с OpenClaw TG)")
  .option("--once", "Один цикл getUpdates и выход", false)
  .action(async (opts: { once?: boolean }) => {
    await runJob("tg-listen", () => runTelegramListener({ once: Boolean(opts.once) }));
  });

program
  .command("learn")
  .description("Сжать owner_feedback → channel-bible/OWNER_FEEDBACK.md")
  .action(async () => {
    await runJob("owner-learn", async () => {
      const { compileOwnerFeedback } = await import("./modules/feedback/index.js");
      return compileOwnerFeedback();
    });
  });

program
  .command("train")
  .description("Калибровка в Telegram: префильтр по OWNER_FEEDBACK → очередь")
  .option("--limit <n>", "Размер очереди человеку", (v) => parseInt(v, 10), 25)
  .option("--scan <n>", "Сколько кандидатов прогнать фильтром", (v) => parseInt(v, 10), 100)
  .option("--no-news", "Не обновлять RSS", false)
  .option("--no-filter", "Без префильтра OWNER_FEEDBACK", false)
  .action(async (opts: { limit?: number; scan?: number; noNews?: boolean; noFilter?: boolean }) => {
    await runJob("train", async () => {
      const { startTrainSession } = await import("./modules/train/index.js");
      return startTrainSession({
        limit: opts.limit,
        scanLimit: opts.scan,
        refreshNews: !opts.noNews,
        useOwnerFilter: !opts.noFilter,
        roundLabel: opts.noFilter ? "Калибровка" : "Калибровка #2",
      });
    });
  });

program
  .command("news")
  .description("Запуск сбора новостей (football-news, RSS MVP)")
  .option("--dry-run", "Без записи raw_items / обновления sources", false)
  .option("--no-recluster", "Не пересклеивать дубли после сбора", false)
  .action(async (opts: { dryRun?: boolean; noRecluster?: boolean }) => {
    await runJob("football-news", () =>
      runFootballNews({ dryRun: Boolean(opts.dryRun), recluster: !opts.noRecluster }),
    );
  });

program
  .command("recluster")
  .description("Пересклеить дубли новостей уже в БД (без RSS)")
  .option("--days <n>", "Окно в днях", (v) => parseInt(v, 10), 5)
  .action(async (opts: { days?: number }) => {
    await runJob("recluster", async () => {
      const { loadConfig } = await import("./config.js");
      const { getDb } = await import("./db/index.js");
      const { reclusterRecent } = await import("./modules/football-news/cluster.js");
      const config = loadConfig();
      const d = config.football_news.dedup;
      return reclusterRecent(
        getDb(),
        {
          hardThreshold: d.similarity_threshold,
          softThreshold: d.soft_similarity,
          titleJaccard: d.title_jaccard,
        },
        opts.days ?? 5,
      );
    });
  });

program
  .command("score")
  .description("Оценка тем (topic-scoring) + карточки в Telegram")
  .option("--dry-run", "Без записи в БД и без Telegram", false)
  .option("--limit <n>", "Макс. кандидатов", (v) => parseInt(v, 10), 24)
  .action(async (opts: { dryRun?: boolean; limit?: number }) => {
    await runJob("topic-scoring", () =>
      runTopicScoring({ dryRun: Boolean(opts.dryRun), limit: opts.limit }),
    );
  });

program
  .command("script")
  .description("Сценарный отдел (research→meat→factcheck→script) для темы")
  .requiredOption("-t, --topic <id>", "topic id", (v) => parseInt(v, 10))
  .option("--force", "Перегенерировать даже если pack есть", false)
  .option("--note <text>", "Правки владельца")
  .option("--fast", "Старый быстрый script-writer без desk", false)
  .action(async (opts: { topic: number; force?: boolean; note?: string; fast?: boolean }) => {
    if (opts.fast) {
      await runJob("script-writer", () =>
        runScriptWriter({
          topicId: opts.topic,
          forceRegenerate: Boolean(opts.force),
          revisionNote: opts.note,
        }),
      );
      return;
    }
    await runJob("script-desk", async () => {
      const { runScriptDesk } = await import("./modules/script-desk/index.js");
      return runScriptDesk({
        topicId: opts.topic,
        forceRegenerate: Boolean(opts.force) || true,
        revisionNote: opts.note,
      });
    });
  });

program
  .command("desk")
  .description("Алиас script: полный сценарный отдел")
  .requiredOption("-t, --topic <id>", "topic id", (v) => parseInt(v, 10))
  .option("--note <text>", "Правки владельца")
  .action(async (opts: { topic: number; note?: string }) => {
    await runJob("script-desk", async () => {
      const { runScriptDesk } = await import("./modules/script-desk/index.js");
      return runScriptDesk({
        topicId: opts.topic,
        forceRegenerate: true,
        revisionNote: opts.note,
      });
    });
  });

program
  .command("footage")
  .description("Разведчик футажа: кандидаты YouTube по теме/пакету (без скачивания)")
  .requiredOption("-t, --topic <id>", "topic id", (v) => parseInt(v, 10))
  .option("-p, --pack <id>", "content pack id", (v) => parseInt(v, 10))
  .option("--type <type>", "topic_type: scandal|verdict|transfer|event|…")
  .option("--hero <names>", "имена героя через запятую")
  .option("--speaker <names>", "имена спикера через запятую")
  .option("--skip-tg", "не слать в Telegram", false)
  .action(
    async (opts: {
      topic: number;
      pack?: number;
      type?: string;
      hero?: string;
      speaker?: string;
      skipTg?: boolean;
    }) => {
      await runJob("footage-scout", async () => {
        const { runFootageScoutForTopic } = await import("./modules/footage-scout/index.js");
        return runFootageScoutForTopic({
          topicId: opts.topic,
          contentPackId: opts.pack,
          topicType: opts.type,
          heroNames: opts.hero?.split(",").map((s) => s.trim()).filter(Boolean),
          speakerNames: opts.speaker?.split(",").map((s) => s.trim()).filter(Boolean),
          skipTelegram: Boolean(opts.skipTg),
        });
      });
    },
  );

program
  .command("yt-quota")
  .description("Статус дневного бюджета YouTube Data API (с запасом прочности)")
  .action(async () => {
    const { getYtQuotaStatus, getYtBudget, YT_COST } = await import(
      "./modules/footage-scout/quota.js"
    );
    const { loadConfig } = await import("./config.js");
    const fs = loadConfig().footage_scout;
    const cfg = {
      dailyQuotaUnits: fs.daily_quota_units,
      safetyMargin: fs.safety_margin,
    };
    const s = getYtQuotaStatus(cfg);
    console.log(
      JSON.stringify(
        {
          ok: true,
          date: s.date,
          google_daily_limit: fs.daily_quota_units,
          safety_margin: fs.safety_margin,
          our_budget: getYtBudget(cfg),
          used: s.used,
          remaining: s.remaining,
          pct_of_budget: s.pctUsed,
          blocked: s.blocked,
          searches_today: s.searches,
          videos_list_today: s.videosLists,
          cost_search: YT_COST.search,
          cost_videos_list: YT_COST.videosList,
          approx_searches_left: Math.floor(s.remaining / YT_COST.search),
          max_api_searches_per_run: fs.max_api_searches_per_run,
        },
        null,
        2,
      ),
    );
  });


program
  .command("youtube-auth-url")
  .description("Показать URL для OAuth YouTube Analytics (offline refresh)")
  .action(() => {
    try {
      const url = getAuthUrl();
      console.log(JSON.stringify({ ok: true, url, hint: "Открой URL, разреши доступ, скопируй code из redirect" }, null, 2));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
      process.exitCode = 1;
    }
  });

program
  .command("youtube-auth-code")
  .description("Обменять authorization code на refresh token → secrets/")
  .argument("<code>", "code из redirect URL")
  .action(async (code: string) => {
    try {
      const tokens = await exchangeAuthCode(code);
      console.log(
        JSON.stringify(
          {
            ok: true,
            has_refresh_token: Boolean(tokens.refresh_token),
            path: oauthStatus().tokens_file,
          },
          null,
          2,
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ ok: false, error: message }, null, 2));
      process.exitCode = 1;
    }
  });

program
  .command("video-add")
  .description("Зарегистрировать опубликованный YouTube-ролик")
  .requiredOption("--youtube-id <id>", "YouTube video id")
  .requiredOption("--title <title>", "Использованный заголовок")
  .option("--published-at <iso>", "Дата публикации ISO", new Date().toISOString())
  .option("--topic <id>", "topic id", (v) => parseInt(v, 10))
  .option("--pack <id>", "content_pack id", (v) => parseInt(v, 10))
  .action((opts: {
    youtubeId: string;
    title: string;
    publishedAt: string;
    topic?: number;
    pack?: number;
  }) => {
    ensureLogDir();
    migrate();
    const result = registerVideo({
      youtubeVideoId: opts.youtubeId,
      title: opts.title,
      publishedAt: opts.publishedAt,
      topicId: opts.topic,
      contentPackId: opts.pack,
    });
    console.log(JSON.stringify({ ok: true, result }, null, 2));
    closeDb();
  });

program
  .command("analytics")
  .description("Сбор метрик YouTube (снимки 24h / 48h / 7d)")
  .option("--video <id>", "только внутренний video id", (v) => parseInt(v, 10))
  .action(async (opts: { video?: number }) => {
    await runJob("yt-analytics-collect", () =>
      runYtAnalyticsCollect({ forceVideoId: opts.video }),
    );
  });

program
  .command("insights")
  .description("Еженедельные выводы (мин. 30 роликов)")
  .action(async () => {
    await runJob("yt-analytics-insights", runYtAnalyticsInsights);
  });

program
  .command("evergreen")
  .description("Сгенерировать evergreen-темы (quiz) и кинуть карточки в Telegram")
  .option("--limit <n>", "число кандидатов", (v) => parseInt(v, 10), 5)
  .option("--dry-run", "только показать, не писать в БД", false)
  .option("--skip-tg", "не слать в Telegram", false)
  .option("--quiz-only", "только викторины", true)
  .action(async (opts: { limit?: number; dryRun?: boolean; skipTg?: boolean }) => {
    await runJob("evergreen", async () => {
      const { loadConfig } = await import("./config.js");
      const { getDb } = await import("./db/index.js");
      const { publishEvergreenTopics, generateEvergreenTopics } = await import(
        "./modules/evergreen/index.js"
      );
      const config = loadConfig();
      if (opts.dryRun) {
        const cands = await generateEvergreenTopics(config, {
          limit: opts.limit ?? 5,
          kinds: ["quiz"],
        });
        return { dryRun: true, candidates: cands };
      }
      return publishEvergreenTopics({
        config,
        db: getDb(),
        limit: opts.limit ?? 5,
        skipTelegram: Boolean(opts.skipTg),
        kinds: ["quiz"],
      });
    });
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(err);
  process.exit(1);
});
