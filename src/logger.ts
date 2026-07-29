import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import pino from "pino";
import { loadConfig } from "./config.js";

let logger: pino.Logger | null = null;

export function getLogger(name?: string): pino.Logger {
  if (!logger) {
    const config = loadConfig();
    mkdirSync(config.paths.log_dir, { recursive: true });

    const targets: pino.TransportTargetOptions[] = [
      {
        target: "pino-pretty",
        level: config.logging.level,
        options: {
          colorize: true,
          translateTime: "SYS:standard",
          ignore: "pid,hostname",
        },
      },
      {
        target: "pino/file",
        level: config.logging.level,
        options: {
          destination: join(config.paths.log_dir, "yt-bot.log"),
          mkdir: true,
        },
      },
    ];

    // В тестах — только stdout без pretty, чтобы не шуметь
    if (process.env.NODE_ENV === "test" || process.env.VITEST) {
      logger = pino({ level: "silent", name: "yt-bot" });
    } else {
      logger = pino(
        { level: config.logging.level, name: "yt-bot" },
        pino.transport({ targets }),
      );
    }
  }

  return name ? logger.child({ module: name }) : logger;
}

export function resetLogger(): void {
  logger = null;
}

/** Убедиться, что каталог логов существует (для CLI / cron). */
export function ensureLogDir(): void {
  const config = loadConfig();
  if (!existsSync(config.paths.log_dir)) {
    mkdirSync(config.paths.log_dir, { recursive: true });
  }
}
