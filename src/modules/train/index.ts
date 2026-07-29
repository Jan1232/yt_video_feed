import type Database from "better-sqlite3";
import { existsSync, readFileSync } from "node:fs";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import { wrapAsData } from "../../utils/sanitize.js";
import { formatOwnerLessonsForPrompt, ownerFeedbackPath } from "../feedback/index.js";
import { runFootballNews } from "../football-news/index.js";
import {
  collectCandidates,
  looksLikeOldEvent,
  type ClusterCandidate,
} from "../topic-scoring/index.js";
import { sendTelegramMessage } from "../../telegram/client.js";
import {
  embedText,
  buildEmbedInput,
  isNearDuplicate,
  titleJaccardScore,
} from "../football-news/index.js";
import { cosineSimilarity } from "../../utils/http.js";

export interface TrainSession {
  chat_id: string;
  active: number;
  queue_json: string;
  cursor: number;
  reviewed: number;
  current_topic_id: number | null;
  current_cluster_id: number | null;
}

export interface TrainStartResult {
  queued: number;
  refreshed: boolean;
  scanned: number;
  auto_rejected: number;
  prefiltered: boolean;
}

const RPL_RE =
  /\b(РПЛ|Российн?ск(?:ая|ой)\s+премьер|Спартак|Зенит|ЦСКА|Локомотив|Краснодар|Динамо\s*М|Факел|Ростов|Крылья\s*Совет|Пари\s*НН|Ахмат|Сочи|Балтика|Оренбург|Рубин|Химки|Торпедо|Кубань)\b/i;

function hoursSince(iso: string | null): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return (Date.now() - t) / 3_600_000;
}

/**
 * Кандидаты для калибровки: свежие кластеры, без LLM.
 * Ретро не выкидываем на этапе сбора — решает префильтр / владелец.
 */
export function collectTrainCandidates(
  db: Database.Database,
  config: AppConfig,
  limit: number,
): ClusterCandidate[] {
  const stale = Math.max(config.topic_scoring.stale_hours, 72);
  const rows = db
    .prepare(
      `SELECT r.id, r.cluster_id, r.title, r.body, r.url, r.published_at, r.fetched_at, s.source_key
       FROM raw_items r
       JOIN sources s ON s.id = r.source_id
       WHERE r.cluster_id IS NOT NULL
         AND COALESCE(r.published_at, r.fetched_at) >= datetime('now', ?)
       ORDER BY COALESCE(r.published_at, r.fetched_at) DESC
       LIMIT 4000`,
    )
    .all(`-${stale} hours`) as Array<{
    id: number;
    cluster_id: number;
    title: string;
    body: string | null;
    url: string | null;
    published_at: string | null;
    fetched_at: string;
    source_key: string;
  }>;

  const used = new Set<number>();
  for (const e of db.prepare(`SELECT raw_item_ids_json FROM topics`).all() as {
    raw_item_ids_json: string;
  }[]) {
    try {
      for (const id of JSON.parse(e.raw_item_ids_json) as number[]) used.add(id);
    } catch {
      /* ignore */
    }
  }

  const byCluster = new Map<number, typeof rows>();
  for (const r of rows) {
    if (used.has(r.id)) continue;
    const list = byCluster.get(r.cluster_id) ?? [];
    list.push(r);
    byCluster.set(r.cluster_id, list);
  }

  const NON_FOOTBALL =
    /\b(хокке|НХЛ|NHL|теннис|NBA|баскетбол|бокс|MMA|формула.?1|биатлон|фигурн|волейбол|гандбол)\b/i;
  const BOOST =
    /\b(АПЛ|Премьер-лиг|Ла\s*Лиг|Сери[яи]\s*А|Бундеслиг|ЛЧ|Лига\s*чемпионов|Арсенал|Ливерпуль|Челси|Манчестер|Реал|Барселон|Бавари|ПСЖ|Мбапп|Холанд|Беллингем|трансфер|Романо)\b/i;

  type Ranked = ClusterCandidate & { rank: number };
  const out: Ranked[] = [];

  for (const [clusterId, items] of byCluster) {
    const primary = items[0]!;
    const text = `${primary.title} ${primary.body ?? ""}`;
    if (NON_FOOTBALL.test(text) && !BOOST.test(text)) continue;

    let rank = 0;
    if (BOOST.test(text)) rank += 40;
    if (RPL_RE.test(text)) rank -= 50;
    if (items.some((i) => i.source_key === "championat" || i.source_key === "sportsru")) rank += 15;
    const publishedAt = primary.published_at ?? primary.fetched_at;
    const age = hoursSince(publishedAt);
    if (age != null) rank += Math.max(0, 24 - age);

    out.push({
      clusterId,
      itemIds: items.map((i) => i.id),
      title: primary.title,
      summaryHint: (primary.body ?? "").slice(0, 400),
      urls: items.map((i) => i.url).filter((u): u is string => Boolean(u)),
      publishedAt,
      ageHours: age,
      rank,
    });
  }

  out.sort((a, b) => b.rank - a.rank || (a.ageHours ?? 999) - (b.ageHours ?? 999));

  // Не тащить в калибровку почти те же новости, что уже в topics
  const topicRows = db
    .prepare(`SELECT title, summary FROM topics ORDER BY id DESC LIMIT 400`)
    .all() as { title: string; summary: string }[];
  const topicEmb = topicRows.map((t) => ({
    title: t.title,
    body: t.summary,
    emb: embedText(buildEmbedInput(t.title, t.summary, 500)),
  }));

  const deduped: ClusterCandidate[] = [];
  for (const c of out) {
    const emb = embedText(buildEmbedInput(c.title, c.summaryHint, 500));
    let dup = false;
    for (const t of topicEmb) {
      const cos = cosineSimilarity(emb, t.emb);
      const jac = titleJaccardScore(c.title, c.summaryHint, t.title, t.body);
      if (isNearDuplicate(cos, jac)) {
        dup = true;
        break;
      }
    }
    // также против уже отобранных в этой очереди
    if (!dup) {
      for (const prev of deduped) {
        const pemb = embedText(buildEmbedInput(prev.title, prev.summaryHint, 500));
        const cos = cosineSimilarity(emb, pemb);
        const jac = titleJaccardScore(c.title, c.summaryHint, prev.title, prev.summaryHint);
        if (isNearDuplicate(cos, jac)) {
          dup = true;
          break;
        }
      }
    }
    if (!dup) {
      const { rank: _r, ...clean } = c;
      deduped.push(clean);
    }
    if (deduped.length >= limit) break;
  }

  return deduped;
}

function loadClusterCandidate(
  db: Database.Database,
  clusterId: number,
): ClusterCandidate | undefined {
  const rows = db
    .prepare(
      `SELECT r.id, r.cluster_id, r.title, r.body, r.url, r.published_at, r.fetched_at, s.source_key
       FROM raw_items r
       JOIN sources s ON s.id = r.source_id
       WHERE r.cluster_id = ?
       ORDER BY COALESCE(r.published_at, r.fetched_at) DESC`,
    )
    .all(clusterId) as Array<{
    id: number;
    cluster_id: number;
    title: string;
    body: string | null;
    url: string | null;
    published_at: string | null;
    fetched_at: string;
    source_key: string;
  }>;
  if (rows.length === 0) return undefined;
  const primary = rows[0]!;
  const publishedAt = primary.published_at ?? primary.fetched_at;
  return {
    clusterId,
    itemIds: rows.map((r) => r.id),
    title: primary.title,
    summaryHint: (primary.body ?? "").slice(0, 400),
    urls: rows.map((r) => r.url).filter((u): u is string => Boolean(u)),
    publishedAt,
    ageHours: hoursSince(publishedAt),
  };
}

function insertRejectedTopic(
  db: Database.Database,
  c: ClusterCandidate,
  reason: string,
): number {
  const result = db
    .prepare(
      `INSERT INTO topics
        (title, summary, raw_item_ids_json, scores_json, total_score, status, filter_passed, filter_reason, updated_at)
       VALUES (?, ?, ?, NULL, NULL, 'rejected', 0, ?, datetime('now'))`,
    )
    .run(c.title, c.summaryHint || c.title, JSON.stringify(c.itemIds), reason);
  return Number(result.lastInsertRowid);
}

/** Жёсткие правила из 1-й калибровки без LLM. */
function heuristicRejectReason(c: ClusterCandidate): string | null {
  const text = `${c.title} ${c.summaryHint}`;
  if (RPL_RE.test(text)) return "auto:owner_rules:РПЛ";
  if (looksLikeOldEvent(text)) return "auto:owner_rules:ретро/старое событие";
  return null;
}

interface LlmFilterItem {
  cluster_id: number;
  pass: boolean;
  reason: string;
}

/**
 * Прогон кандидатов через OWNER_FEEDBACK + LLM.
 * Не прошедшие пишутся в topics как rejected (чтобы не всплывали снова).
 */
export async function prefilterWithOwnerRules(
  db: Database.Database,
  config: AppConfig,
  candidates: ClusterCandidate[],
): Promise<{ passed: ClusterCandidate[]; rejected: number }> {
  const log = getLogger("train-filter");
  const lessons = formatOwnerLessonsForPrompt(db, { maxChars: 3200, recentLimit: 40 });
  const passed: ClusterCandidate[] = [];
  let rejected = 0;

  const afterHeuristic: ClusterCandidate[] = [];
  for (const c of candidates) {
    const reason = heuristicRejectReason(c);
    if (reason) {
      insertRejectedTopic(db, c, reason);
      rejected++;
      continue;
    }
    afterHeuristic.push(c);
  }

  const batchSize = 8;
  for (let i = 0; i < afterHeuristic.length; i += batchSize) {
    const batch = afterHeuristic.slice(i, i + batchSize);
    const payload = batch.map((c) => ({
      cluster_id: c.clusterId,
      title: c.title,
      body: c.summaryHint,
      age_hours: c.ageHours,
    }));

    const system = [
      "Ты фильтр тем для YouTube Shorts «ВСЕ НА ФУТБОЛ».",
      "Строго соблюдай OWNER FEEDBACK владельца.",
      "Верни ТОЛЬКО JSON-массив:",
      '[{"cluster_id":number,"pass":boolean,"reason":string}]',
      "pass=false если: РПЛ; слух без подтверждения; слабый инфоповод без конфликта/цифры/поворота;",
      "ретро/старое событие; не еврофутбол ядра канала; проходная новость.",
      "pass=true только если тема реально тянет Shorts 30–45с.",
    ].join("\n");

    const user = [lessons, "", wrapAsData("candidates", JSON.stringify(payload, null, 2))].join(
      "\n",
    );

    try {
      const res = await chatCompletion({
        module: "train-prefilter",
        model: config.llm.filter_model,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        maxTokens: config.llm.max_tokens_filter,
        temperature: 0.1,
      });
      const parsed = extractJson<LlmFilterItem[]>(res.content);
      const byId = new Map(parsed.map((p) => [p.cluster_id, p]));
      for (const c of batch) {
        const f = byId.get(c.clusterId);
        if (f && f.pass) {
          passed.push(c);
        } else {
          insertRejectedTopic(
            db,
            c,
            `auto:owner_llm:${f?.reason ?? "filter_no_pass"}`.slice(0, 400),
          );
          rejected++;
        }
      }
    } catch (err) {
      log.error({ err, batch: batch.map((b) => b.clusterId) }, "prefilter batch failed");
      // при сбое LLM не теряем пачку — отдаём человеку
      passed.push(...batch);
    }
  }

  log.info(
    { input: candidates.length, passed: passed.length, rejected },
    "owner prefilter done",
  );
  return { passed, rejected };
}

export function getTrainSession(
  db: Database.Database,
  chatId: string | number,
): TrainSession | undefined {
  return db
    .prepare(`SELECT * FROM train_sessions WHERE chat_id = ?`)
    .get(String(chatId)) as TrainSession | undefined;
}

export function stopTrainSession(db: Database.Database, chatId: string | number): void {
  db.prepare(
    `UPDATE train_sessions SET active = 0, updated_at = datetime('now') WHERE chat_id = ?`,
  ).run(String(chatId));
}

function saveSession(
  db: Database.Database,
  chatId: string | number,
  data: {
    queue: number[];
    cursor: number;
    reviewed: number;
    active?: boolean;
    currentTopicId?: number | null;
    currentClusterId?: number | null;
  },
): void {
  db.prepare(
    `INSERT INTO train_sessions
      (chat_id, active, queue_json, cursor, reviewed, current_topic_id, current_cluster_id, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id) DO UPDATE SET
       active = excluded.active,
       queue_json = excluded.queue_json,
       cursor = excluded.cursor,
       reviewed = excluded.reviewed,
       current_topic_id = excluded.current_topic_id,
       current_cluster_id = excluded.current_cluster_id,
       updated_at = datetime('now')`,
  ).run(
    String(chatId),
    data.active === false ? 0 : 1,
    JSON.stringify(data.queue),
    data.cursor,
    data.reviewed,
    data.currentTopicId ?? null,
    data.currentClusterId ?? null,
  );
}

function insertTrainTopic(
  db: Database.Database,
  c: ClusterCandidate,
  reason: string,
): number {
  const result = db
    .prepare(
      `INSERT INTO topics
        (title, summary, raw_item_ids_json, scores_json, total_score, status, filter_passed, filter_reason, updated_at)
       VALUES (?, ?, ?, NULL, NULL, 'new', 0, ?, datetime('now'))`,
    )
    .run(c.title, c.summaryHint || c.title, JSON.stringify(c.itemIds), reason);
  return Number(result.lastInsertRowid);
}

function formatTrainCard(
  index: number,
  total: number,
  topicId: number,
  c: ClusterCandidate,
  roundLabel: string,
): string {
  const age =
    c.ageHours == null
      ? "?"
      : c.ageHours < 1
        ? `${Math.round(c.ageHours * 60)}м`
        : `${c.ageHours.toFixed(1)}ч`;
  const urls = c.urls.slice(0, 3).join("\n") || "—";
  return [
    `🎓 ${roundLabel} ${index}/${total}`,
    `тема #${topicId} · кластер ${c.clusterId} · возраст ~${age}`,
    ``,
    c.title,
    ``,
    (c.summaryHint || "").slice(0, 500),
    ``,
    urls,
    ``,
    `✅ = взяли бы · ❌ / тег = брак · ⏭ = далее`,
    `/stop — конец · /learn — сжать правила`,
  ].join("\n");
}

export async function sendCurrentTrainCard(
  db: Database.Database,
  chatId: string | number,
  roundLabel = "Калибровка",
): Promise<{ done: boolean; topicId?: number }> {
  const session = getTrainSession(db, chatId);
  if (!session || !session.active) return { done: true };

  let queue: number[] = [];
  try {
    queue = JSON.parse(session.queue_json) as number[];
  } catch {
    queue = [];
  }

  if (session.cursor >= queue.length) {
    stopTrainSession(db, chatId);
    await sendTelegramMessage(
      `🏁 Калибровка окончена. Разобрано: ${session.reviewed}.\nЖми /learn чтобы обновить правила.`,
    );
    return { done: true };
  }

  const clusterId = queue[session.cursor]!;
  const candidate = loadClusterCandidate(db, clusterId);
  if (!candidate) {
    saveSession(db, chatId, {
      queue,
      cursor: session.cursor + 1,
      reviewed: session.reviewed,
      currentTopicId: null,
      currentClusterId: null,
    });
    return sendCurrentTrainCard(db, chatId, roundLabel);
  }

  const topicId = insertTrainTopic(db, candidate, "train_session");

  saveSession(db, chatId, {
    queue,
    cursor: session.cursor,
    reviewed: session.reviewed,
    currentTopicId: topicId,
    currentClusterId: clusterId,
  });

  const text = formatTrainCard(session.cursor + 1, queue.length, topicId, candidate, roundLabel);
  await sendTelegramMessage(text, {
    buttons: [
      [
        { text: "✅ Взяли бы", callback_data: `train:yes:${topicId}` },
        { text: "❌ Нет", callback_data: `train:no:${topicId}` },
      ],
      [
        { text: "🏛 Ретро", callback_data: `train:tag:${topicId}:ретро` },
        { text: "🚫 Не наше", callback_data: `train:tag:${topicId}:не_наше` },
        { text: "😴 Слабо", callback_data: `train:tag:${topicId}:слабо` },
      ],
      [
        { text: "👂 Слухи", callback_data: `train:tag:${topicId}:слухи` },
        { text: "📋 Дубль", callback_data: `train:tag:${topicId}:дубль` },
        { text: "⏭ Далее", callback_data: `train:skip:${topicId}` },
      ],
    ],
  });

  return { done: false, topicId };
}

export async function advanceTrainAfterReview(
  db: Database.Database,
  chatId: string | number,
): Promise<void> {
  const session = getTrainSession(db, chatId);
  if (!session || !session.active) return;

  let queue: number[] = [];
  try {
    queue = JSON.parse(session.queue_json) as number[];
  } catch {
    queue = [];
  }

  saveSession(db, chatId, {
    queue,
    cursor: session.cursor + 1,
    reviewed: session.reviewed + 1,
    currentTopicId: null,
    currentClusterId: null,
  });

  await sendCurrentTrainCard(db, chatId, "Калибровка #2");
}

export async function startTrainSession(opts?: {
  db?: Database.Database;
  chatId?: string | number;
  limit?: number;
  /** Сколько кандидатов прогнать через фильтр до очереди */
  scanLimit?: number;
  refreshNews?: boolean;
  /** Префильтр по OWNER_FEEDBACK (по умолчанию: если файл есть) */
  useOwnerFilter?: boolean;
  roundLabel?: string;
}): Promise<TrainStartResult> {
  const log = getLogger("train");
  const db = opts?.db ?? getDb();
  const config = loadConfig();
  const envChat = process.env.TELEGRAM_CHAT_ID ?? "";
  const chatId = opts?.chatId ?? envChat;
  if (!chatId) throw new Error("TELEGRAM_CHAT_ID пуст");

  let refreshed = false;
  if (opts?.refreshNews !== false) {
    log.info("refreshing news before train");
    await sendTelegramMessage("📡 Обновляю ленту новостей…");
    try {
      await runFootballNews({ dryRun: false });
      refreshed = true;
    } catch (err) {
      log.warn({ err }, "news refresh failed, continue with DB");
      await sendTelegramMessage("⚠️ Парсер новостей сбойнул — беру то, что уже в БД.");
    }
  }

  const queueLimit = opts?.limit ?? 25;
  const scanLimit = opts?.scanLimit ?? Math.max(queueLimit * 4, 80);
  const feedbackFile = ownerFeedbackPath();
  const hasOwnerRules =
    existsSync(feedbackFile) && readFileSync(feedbackFile, "utf8").length > 200;
  const useOwnerFilter = opts?.useOwnerFilter ?? hasOwnerRules;

  let pool = collectTrainCandidates(db, config, scanLimit);
  if (pool.length < 5) {
    pool = collectCandidates(db, config, scanLimit);
  }

  let autoRejected = 0;
  let prefiltered = false;
  let forQueue = pool;

  if (useOwnerFilter && pool.length > 0) {
    await sendTelegramMessage(
      `🧠 Префильтр по правилам 1-й калибровки: сканирую ${pool.length} новостей из БД…`,
    );
    const result = await prefilterWithOwnerRules(db, config, pool);
    forQueue = result.passed;
    autoRejected = result.rejected;
    prefiltered = true;
    await sendTelegramMessage(
      `Фильтр: осталось ${forQueue.length} из ${pool.length} (авто-отсев ${autoRejected}).`,
    );
  }

  const queue = forQueue.slice(0, queueLimit).map((c) => c.clusterId);
  saveSession(db, chatId, {
    queue,
    cursor: 0,
    reviewed: 0,
    active: true,
    currentTopicId: null,
    currentClusterId: null,
  });

  const roundLabel = opts?.roundLabel ?? (prefiltered ? "Калибровка #2" : "Калибровка");
  await sendTelegramMessage(
    [
      `🎓 ${roundLabel}: в очереди ${queue.length} (уже с учётом правил).`,
      `Режим: карточка → ответ → следующая.`,
      `/stop · /learn`,
    ].join("\n"),
  );

  if (queue.length === 0) {
    stopTrainSession(db, chatId);
    await sendTelegramMessage(
      "Пусто после фильтра. Набери ещё новостей или /train без фильтра.",
    );
  } else {
    await sendCurrentTrainCard(db, chatId, roundLabel);
  }

  const out: TrainStartResult = {
    queued: queue.length,
    refreshed,
    scanned: pool.length,
    auto_rejected: autoRejected,
    prefiltered,
  };
  log.info(out, "train session started");
  return out;
}
