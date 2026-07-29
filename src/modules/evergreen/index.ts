/**
 * Evergreen-генератор: викторины (и позже эдиты) → topics + карточки в TG.
 */

import type Database from "better-sqlite3";
import type { AppConfig } from "../../config.js";
import { getLogger } from "../../logger.js";
import { sendTelegramMessage } from "../../telegram/client.js";

export interface EvergreenCandidate {
  content_kind: "edit" | "quiz";
  subtype: string;
  title: string;
  summary: string;
  seed: Record<string, unknown>;
  source: "anniversary" | "rotation" | "news_trigger";
}

const QUIZ_ROTATION: Array<{ answer: string; seed: Record<string, unknown>; tease: string }> = [
  {
    answer: "Кака",
    tease: "Золотой мяч и два топ-клуба Европы",
    seed: { player: "Kaká", clubs: ["São Paulo", "Milan", "Real Madrid"], ballon_dor: 2007 },
  },
  {
    answer: "Андрес Иньеста",
    tease: "Гол в финале ЧМ и вся карьера в одном клубе",
    seed: { player: "Andrés Iniesta", clubs: ["Barcelona"], famous_goal: "WC 2010 final" },
  },
  {
    answer: "Зинедин Зидан",
    tease: "Два гола Бразилии в финале ЧМ-98",
    seed: { player: "Zinedine Zidane", clubs: ["Juventus", "Real Madrid"], wc: 1998 },
  },
  {
    answer: "Лука Модрич",
    tease: "Золотой мяч после ЧМ и годы в Мадриде",
    seed: { player: "Luka Modrić", clubs: ["Tottenham", "Real Madrid"], ballon_dor: 2018 },
  },
  {
    answer: "Арьен Роббен",
    tease: "Фирменный уход влево и гол в финале ЛЧ",
    seed: {
      player: "Arjen Robben",
      clubs: ["Chelsea", "Real Madrid", "Bayern"],
      trademark: "cut inside",
    },
  },
  {
    answer: "Франческо Тотти",
    tease: "Вся жизнь в одном римском клубе",
    seed: { player: "Francesco Totti", clubs: ["Roma"], one_club: true },
  },
  {
    answer: "Паоло Мальдини",
    tease: "Капитан «Милана» на четверть века",
    seed: { player: "Paolo Maldini", clubs: ["Milan"], defender: true },
  },
  {
    answer: "Роналдиньо",
    tease: "Золотой мяч и улыбка Барселоны",
    seed: { player: "Ronaldinho", clubs: ["PSG", "Barcelona", "Milan"], ballon_dor: 2005 },
  },
  {
    answer: "Андрей Шевченко",
    tease: "Украинец — легенда «Милана» и Золотой мяч",
    seed: { player: "Andriy Shevchenko", clubs: ["Dynamo Kyiv", "Milan", "Chelsea"], ballon_dor: 2004 },
  },
  {
    answer: "Хави",
    tease: "Мозг тики-таки и вечный полузащитник Барсы",
    seed: { player: "Xavi", clubs: ["Barcelona"], midfielder: true },
  },
];

export async function generateEvergreenTopics(
  _config: AppConfig,
  opts?: { limit?: number; kinds?: Array<"quiz" | "edit"> },
): Promise<EvergreenCandidate[]> {
  const log = getLogger("evergreen");
  const limit = opts?.limit ?? 5;
  const kinds = opts?.kinds ?? ["quiz"];
  const day = new Date().getUTCDate();
  const out: EvergreenCandidate[] = [];

  if (kinds.includes("quiz")) {
    for (let i = 0; i < Math.min(limit, QUIZ_ROTATION.length); i++) {
      const idx = (day + i * 3) % QUIZ_ROTATION.length;
      const item = QUIZ_ROTATION[idx]!;
      out.push({
        content_kind: "quiz",
        subtype: "guess_player",
        title: `Угадай игрока · ${item.tease}`,
        summary:
          "Викторина Shorts: 3–5 подсказок (сложная→лёгкая), пауза 3с, ответ. Только своя графика CapCut — без чужого видео.",
        seed: { ...item.seed, expected_answer: item.answer },
        source: "rotation",
      });
    }
  }

  if (kinds.includes("edit") && out.length < limit) {
    out.push({
      content_kind: "edit",
      subtype: "top_n",
      title: "Топ-5 голов Зидана за «Реал» — с разбором каждого",
      summary: "Эдит top_n: нарратив + закадр, не компиляция под музыку.",
      seed: { player: "Zidane", club: "Real Madrid", n: 5 },
      source: "rotation",
    });
  }

  log.info({ n: out.length }, "evergreen candidates");
  return out.slice(0, limit);
}

function formatEvergreenCard(
  topicId: number,
  c: EvergreenCandidate,
): string {
  const kindLabel = c.content_kind === "quiz" ? "🧩 Викторина" : "🎞️ Эдит";
  return [
    `${kindLabel} · тема #${topicId}`,
    c.title,
    "",
    c.summary,
    "",
    `Источник: ${c.source} · ${c.subtype}`,
    "Копирайт-риск: 🟢 (своя графика)",
  ].join("\n");
}

/** Записать темы в БД и кинуть карточки в Telegram с кнопками Взять/Отклонить. */
export async function publishEvergreenTopics(opts: {
  config: AppConfig;
  db: Database.Database;
  limit?: number;
  dryRun?: boolean;
  skipTelegram?: boolean;
  kinds?: Array<"quiz" | "edit">;
}): Promise<{ inserted: number[]; sent: number; candidates: EvergreenCandidate[] }> {
  const log = getLogger("evergreen");
  const cands = await generateEvergreenTopics(opts.config, {
    limit: opts.limit ?? 5,
    kinds: opts.kinds ?? ["quiz"],
  });

  if (opts.dryRun) {
    return { inserted: [], sent: 0, candidates: cands };
  }

  const ins = opts.db.prepare(
    `INSERT INTO topics (title, summary, raw_item_ids_json, scores_json, total_score, status, filter_passed, filter_reason, content_kind, updated_at)
     VALUES (?, ?, '[]', ?, 8.5, 'new', 1, 'evergreen', ?, datetime('now'))`,
  );

  const ids: number[] = [];
  let sent = 0;

  for (const c of cands) {
    const info = ins.run(
      c.title,
      c.summary,
      JSON.stringify({
        seed: c.seed,
        source: c.source,
        subtype: c.subtype,
        evergreen: true,
      }),
      c.content_kind,
    );
    const topicId = Number(info.lastInsertRowid);
    ids.push(topicId);

    if (!opts.skipTelegram) {
      const r = await sendTelegramMessage(formatEvergreenCard(topicId, c), {
        buttons: [
          [
            { text: "✅ Взять", callback_data: `topic:approve:${topicId}` },
            { text: "❌ Отклонить", callback_data: `topic:reject:${topicId}` },
          ],
        ],
      });
      if (r.ok) sent += 1;
    }
  }

  log.info({ ids, sent }, "evergreen published");
  return { inserted: ids, sent, candidates: cands };
}
