/**
 * Разведчик футажа: по пакету темы ищет кандидаты YouTube (ссылки + риск прав).
 * Скачивание/нарезка — вне системы.
 *
 *   npx tsx src/cli.ts footage -t <topicId>
 *   или автоматически после script-desk
 */

import type Database from "better-sqlite3";
import { loadConfig, type AppConfig } from "../../config.js";
import { getDb } from "../../db/index.js";
import type { TopicRow } from "../../db/types.js";
import { getLogger } from "../../logger.js";
import { sendTelegramMessage } from "../../telegram/client.js";
import { chunkTelegram } from "../script-writer/index.js";
import type { TopicType } from "../script-desk/topic-type.js";
import { classifyChannel, riskEmoji, type FootageRisk, type FootageSourceKind } from "./channels.js";
import { reviewFootageWithLlm, type LlmFootageVerdict } from "./llm-review.js";
import { extractTeamsFromText, planFootageQueries } from "./queries.js";
import { getYtQuotaStatus } from "./quota.js";
import { hardPrefilter } from "./relevance.js";
import { buildTopicVector, semanticRelevance } from "./relevance-semantic.js";
import { fetchVideoMeta, searchYoutubeVideos } from "./youtube.js";

export interface FootageScoutInput {
  topicId: number;
  contentPackId: number;
  topicType: TopicType | string;
  mainEvent: string;
  heroNames: string[];
  speakerNames: string[];
  topicTitle?: string;
  teams?: string[];
  /** Кусок хука/сценария — чтобы запросы и фильтр совпадали с темой */
  scriptHint?: string;
  /** Минуты голов из API-Football (метаданные для владельца) */
  goalMinutes?: number[];
}

export interface FootageCandidate {
  videoId: string;
  url: string;
  title: string;
  channelTitle: string;
  channelId: string;
  publishedAt: string | null;
  durationSec: number | null;
  risk: FootageRisk;
  riskReason: string;
  sourceKind: FootageSourceKind;
  queryUsed: string;
  rankScore: number;
  /** Косинус с темой 0..1 */
  sem?: number;
  clipType?: string;
  usableMoments?: string;
  rightsNote?: string;
  llmUsefulness?: number;
}

export interface FootageScoutResult {
  ok: boolean;
  reason?: string;
  queries: string[];
  candidates: FootageCandidate[];
  sentToTelegram: boolean;
}

function daysSince(iso: string | null): number {
  if (!iso) return 365;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 365;
  return Math.max(0, (Date.now() - t) / 86_400_000);
}

function rankCandidate(c: {
  risk: FootageRisk;
  publishedAt: string | null;
  durationSec: number | null;
  title: string;
  relevanceBonus?: number;
  /** Слова из темы — буст только если они реально в сюжете */
  topicBlob?: string;
}): number {
  let score = c.relevanceBonus ?? 0;
  if (c.risk === "green") score += 50;
  else if (c.risk === "yellow") score += 20;
  else score -= 10;

  const age = daysSince(c.publishedAt);
  if (age <= 14) score += 15;
  else if (age <= 90) score += 8;
  else if (age <= 365) score += 3;

  const dur = c.durationSec ?? 0;
  if (dur >= 120 && dur <= 2400) score += 10;
  else if (dur > 0 && dur < 60) score += 2;

  const topic = (c.topicBlob ?? "").toLowerCase();
  // Буст «инцидент/пресс» только если такие слова есть в теме
  if (
    /\b(concussion|referee|press|conference|интервью|пресс|сотрясен|драк|brawl|fight)\b/i.test(
      topic,
    ) &&
    /\b(concussion|referee|press|conference|интервью|пресс|сотрясен|драк|brawl|fight)\b/i.test(
      c.title,
    )
  ) {
    score += 8;
  }
  if (/highlights?|хайлайт|full\s+match|полный\s+матч/i.test(c.title) && c.risk !== "green") {
    score -= 12;
  }

  return score;
}

function formatDuration(sec: number | null): string {
  if (sec == null || sec <= 0) return "?";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}ч ${m % 60}м`;
  }
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatFootageMessage(
  topicId: number,
  packId: number,
  candidates: FootageCandidate[],
  queries: string[],
  extras?: { goalMinutes?: number[] },
): string {
  const lines: string[] = [
    `🎬 Футаж-кандидаты · тема #${topicId} · pack #${packId}`,
    ``,
    `Скачивание и нарезка — вручную (CapCut и т.п.). Здесь только разведка.`,
  ];
  if (extras?.goalMinutes?.length) {
    lines.push(`Минуты голов (API): ${extras.goalMinutes.join(", ")}′`);
  }
  try {
    const q = getYtQuotaStatus();
    lines.push(
      `YouTube API сегодня: ${q.used}/${q.budget} units (${q.pctUsed}% бюджета, запас ${(100 - q.pctUsed)}%)${q.blocked ? " · BLOCKED" : ""}`,
    );
  } catch {
    /* db may be mid-migrate */
  }
  lines.push(``);

  if (candidates.length === 0) {
    lines.push("Релевантных роликов не нашли (мусор отфильтрован).");
    lines.push("Собирай на графике / лицензионных фото — или поищи вручную по запросам:");
    for (const q of queries.slice(0, 6)) lines.push(`· ${q}`);
    return lines.join("\n");
  }

  candidates.slice(0, 8).forEach((c, i) => {
    const ch = c.channelTitle || "канал ?";
    const semStr = c.sem != null ? ` · sem ${c.sem.toFixed(2)}` : "";
    const typeStr = c.clipType ? ` · ${c.clipType}` : "";
    lines.push(
      `${i + 1}. ${riskEmoji(c.risk)} ${c.risk.toUpperCase()} · ${c.sourceKind}${typeStr}${semStr}`,
      `   ${c.title.slice(0, 100)}`,
      `   ${ch} · ${formatDuration(c.durationSec)} · ${c.publishedAt?.slice(0, 10) ?? "дата?"}`,
      `   ${c.riskReason}`,
    );
    if (c.usableMoments) lines.push(`   ⏱ ${c.usableMoments.slice(0, 120)}`);
    if (c.rightsNote) lines.push(`   ⚖ ${c.rightsNote.slice(0, 100)}`);
    lines.push(`   ${c.url}`, ``);
  });

  lines.push(`Запросы: ${queries.slice(0, 4).join(" · ")}`);
  return lines.join("\n");
}

function saveCandidates(
  db: Database.Database,
  input: FootageScoutInput,
  candidates: FootageCandidate[],
): void {
  db.prepare(`DELETE FROM footage_candidates WHERE content_pack_id = ?`).run(input.contentPackId);
  const ins = db.prepare(
    `INSERT INTO footage_candidates
      (content_pack_id, topic_id, video_id, url, title, channel_title, channel_id,
       published_at, duration_sec, risk, risk_reason, source_kind, query_used, rank_score, meta_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tx = db.transaction(() => {
    for (const c of candidates) {
      const meta = {
        sem: c.sem,
        clip_type: c.clipType,
        usable_moments: c.usableMoments,
        rights_note: c.rightsNote,
        llm_usefulness: c.llmUsefulness,
      };
      ins.run(
        input.contentPackId,
        input.topicId,
        c.videoId,
        c.url,
        c.title,
        c.channelTitle || null,
        c.channelId || null,
        c.publishedAt,
        c.durationSec,
        c.risk,
        c.riskReason,
        c.sourceKind,
        c.queryUsed,
        c.rankScore,
        JSON.stringify(meta),
      );
    }
  });
  tx();
}

export async function runFootageScout(opts: {
  input: FootageScoutInput;
  config?: AppConfig;
  db?: Database.Database;
  skipTelegram?: boolean;
  maxCandidates?: number;
}): Promise<FootageScoutResult> {
  const log = getLogger("footage-scout");
  const config = opts.config ?? loadConfig();
  const db = opts.db ?? getDb();
  const maxN = opts.maxCandidates ?? config.footage_scout?.max_candidates ?? 8;

  const teams = [
    ...(opts.input.teams ?? []),
    ...extractTeamsFromText(
      opts.input.mainEvent,
      opts.input.topicTitle ?? "",
      ...opts.input.heroNames,
    ),
  ].filter((t, i, a) => a.indexOf(t) === i);

  const scriptHint = opts.input.scriptHint;
  const topicBlob = [
    opts.input.mainEvent,
    opts.input.topicTitle ?? "",
    scriptHint ?? "",
    ...opts.input.heroNames,
  ].join(" ");

  const queries = await planFootageQueries(
    {
      topicType: opts.input.topicType,
      mainEvent: opts.input.mainEvent,
      heroNames: opts.input.heroNames,
      speakerNames: opts.input.speakerNames,
      topicTitle: opts.input.topicTitle,
      teams,
      scriptHint,
    },
    config,
  );

  log.info(
    { topicId: opts.input.topicId, packId: opts.input.contentPackId, queries, teams },
    "footage scout start",
  );

  const quotaCfg = {
    dailyQuotaUnits: config.footage_scout?.daily_quota_units,
    safetyMargin: config.footage_scout?.safety_margin,
    maxApiSearchesPerRun: config.footage_scout?.max_api_searches_per_run,
    minIntervalMs: config.footage_scout?.min_interval_ms,
  };

  const raw = await searchYoutubeVideos(queries, {
    maxPerQuery: config.footage_scout?.max_per_query ?? 5,
    maxTotal: 24,
    quotaCfg,
  });

  const meta = await fetchVideoMeta(
    raw.map((r) => r.videoId),
    quotaCfg,
  );

  const topicVec = await buildTopicVector({
    mainEvent: opts.input.mainEvent,
    topicTitle: opts.input.topicTitle,
    heroNames: opts.input.heroNames,
    scriptHint,
  });
  const REL_THRESHOLD = config.footage_scout?.rel_threshold ?? 0.78;

  type Scored = FootageCandidate & { sem: number };
  const scored: Scored[] = [];
  let dropped = 0;
  for (const r of raw) {
    const pre = hardPrefilter(r.title, r.channelTitle, topicBlob);
    if (pre.drop) {
      dropped += 1;
      log.info({ title: r.title.slice(0, 80), reason: pre.reason }, "footage drop");
      continue;
    }

    const m = meta.get(r.videoId);
    const description = r.description || "";
    const tags = m?.tags ?? [];
    const sem = await semanticRelevance(topicVec, {
      title: r.title,
      description,
      tags,
      channelTitle: r.channelTitle,
    });
    if (sem < REL_THRESHOLD) {
      dropped += 1;
      log.info(
        { title: r.title.slice(0, 80), sem: Number(sem.toFixed(3)), threshold: REL_THRESHOLD },
        "footage drop low sem",
      );
      continue;
    }

    const cls = classifyChannel(r.channelTitle, r.channelId, r.title);
    const durationSec = m?.durationSec ?? null;
    scored.push({
      videoId: r.videoId,
      url: r.url,
      title: r.title,
      channelTitle: r.channelTitle,
      channelId: r.channelId,
      publishedAt: r.publishedAt,
      durationSec,
      risk: cls.risk,
      riskReason: cls.reason,
      sourceKind: cls.kind,
      queryUsed: r.queryUsed,
      sem,
      rankScore: rankCandidate({
        risk: cls.risk,
        publishedAt: r.publishedAt,
        durationSec,
        title: r.title,
        relevanceBonus: sem * 100,
        topicBlob,
      }),
    });
  }

  scored.sort((a, b) => b.rankScore - a.rankScore);
  const preTop = scored.slice(0, 10);

  let verdicts: LlmFootageVerdict[] = [];
  try {
    verdicts = await reviewFootageWithLlm(
      config,
      topicBlob,
      preTop.map((c) => ({
        videoId: c.videoId,
        title: c.title,
        description: raw.find((r) => r.videoId === c.videoId)?.description ?? "",
        tags: meta.get(c.videoId)?.tags ?? [],
        channelTitle: c.channelTitle,
        durationSec: c.durationSec,
      })),
    );
  } catch (err) {
    log.warn({ err }, "llm footage review failed — fallback на эмбеддинг-ранг");
  }

  const vById = new Map(verdicts.map((v) => [v.videoId, v]));
  const finalRanked: FootageCandidate[] = [];
  for (const c of preTop) {
    const v = vById.get(c.videoId);
    if (v?.drop) {
      dropped += 1;
      log.info({ title: c.title.slice(0, 80), reason: v.reason }, "footage drop llm");
      continue;
    }
    const bump = v ? v.usefulness * 6 : 0;
    finalRanked.push({
      ...c,
      rankScore: c.rankScore + bump,
      clipType: v?.clip_type,
      usableMoments: v?.usable_moments,
      rightsNote: v?.rights_note,
      llmUsefulness: v?.usefulness,
    });
  }
  finalRanked.sort((a, b) => b.rankScore - a.rankScore);

  const top = finalRanked.slice(0, maxN);
  log.info(
    { kept: top.length, dropped, threshold: REL_THRESHOLD, llmVerdicts: verdicts.length },
    "footage relevance filter",
  );

  try {
    saveCandidates(db, opts.input, top);
  } catch (err) {
    log.warn({ err }, "save footage_candidates failed — run migrate?");
  }

  let sentToTelegram = false;
  if (!opts.skipTelegram) {
    const text = formatFootageMessage(
      opts.input.topicId,
      opts.input.contentPackId,
      top,
      queries,
      { goalMinutes: opts.input.goalMinutes },
    );
    const chunks = chunkTelegram(text, 3900);
    for (const ch of chunks) {
      const r = await sendTelegramMessage(ch);
      if (r.ok) sentToTelegram = true;
    }
  }

  log.info(
    {
      topicId: opts.input.topicId,
      found: top.length,
      green: top.filter((c) => c.risk === "green").length,
      sentToTelegram,
      quota: getYtQuotaStatus(quotaCfg),
    },
    "footage scout done",
  );

  return { ok: true, queries, candidates: top, sentToTelegram };
}

/** CLI / ручной прогон: восстановить контекст из последнего pack + topic. */
export async function runFootageScoutForTopic(opts: {
  topicId: number;
  contentPackId?: number;
  skipTelegram?: boolean;
  /** Если meat нет — эвристика из title */
  heroNames?: string[];
  speakerNames?: string[];
  topicType?: string;
  mainEvent?: string;
}): Promise<FootageScoutResult> {
  const db = getDb();
  const topic = db.prepare(`SELECT * FROM topics WHERE id = ?`).get(opts.topicId) as
    | TopicRow
    | undefined;
  if (!topic) return { ok: false, reason: "topic_not_found", queries: [], candidates: [], sentToTelegram: false };

  let packId = opts.contentPackId;
  if (!packId) {
    const row = db
      .prepare(`SELECT id FROM content_packs WHERE topic_id = ? ORDER BY id DESC LIMIT 1`)
      .get(opts.topicId) as { id: number } | undefined;
    packId = row?.id;
  }
  if (!packId) {
    return { ok: false, reason: "pack_missing", queries: [], candidates: [], sentToTelegram: false };
  }

  const packRow = db
    .prepare(`SELECT script_json FROM content_packs WHERE id = ?`)
    .get(packId) as { script_json: string };
  let packText = "";
  try {
    const s = JSON.parse(packRow.script_json) as {
      hook?: string;
      phrases?: Array<{ text: string }>;
    };
    packText = [s.hook ?? "", ...(s.phrases ?? []).map((p) => p.text)].join(" ");
  } catch {
    /* ignore */
  }

  const mainEvent = opts.mainEvent ?? topic.title;
  // Не брать клубы из полного сценария — только из события/заголовка
  const teams = extractTeamsFromText(mainEvent, topic.title, ...(opts.heroNames ?? []));

  return runFootageScout({
    input: {
      topicId: opts.topicId,
      contentPackId: packId,
      topicType: opts.topicType ?? "event",
      mainEvent,
      heroNames: opts.heroNames ?? [],
      speakerNames: opts.speakerNames ?? [],
      topicTitle: topic.title,
      teams,
      scriptHint: packText.slice(0, 500),
    },
    skipTelegram: opts.skipTelegram,
  });
}
