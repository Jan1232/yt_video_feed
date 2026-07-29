/**
 * Калибровка порога semantic relevance для footage-scout.
 *
 *   npx tsx src/tools/calibrate-footage.ts collect [--limit 12]
 *   → calib/footage-pairs.jsonl + calib/footage-for-label.json
 *
 *   # разметь label: 1=good (взял бы в CapCut), 0=bad
 *   # сохрани как calib/footage-answer.json (массив или JSONL)
 *
 *   npx tsx src/tools/calibrate-footage.ts analyze [footage-answer.json]
 *   → рекомендуемый rel_threshold по F1
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig, PROJECT_ROOT } from "../config.js";
import { getDb } from "../db/index.js";
import { hardPrefilter } from "../modules/footage-scout/relevance.js";
import {
  buildTopicVector,
  semanticRelevance,
} from "../modules/footage-scout/relevance-semantic.js";
import { extractTeamsFromText, planFootageQueries } from "../modules/footage-scout/queries.js";
import { fetchVideoMeta, searchYoutubeVideos } from "../modules/footage-scout/youtube.js";

const DIR = resolve(PROJECT_ROOT, "calib");
const PAIRS = resolve(DIR, "footage-pairs.jsonl");
const FOR_LABEL = resolve(DIR, "footage-for-label.json");
const ANSWER = resolve(DIR, "footage-answer.json");

export interface FootageCalibPair {
  id: string;
  topic_id: number;
  pack_id: number;
  topic_title: string;
  main_event: string;
  video_id: string;
  url: string;
  title: string;
  description: string;
  channel: string;
  sem: number;
  /** 1 = годится в нарезку под тему; 0 = нет. Заполняет человек. */
  label: 0 | 1 | null;
}

const INSTRUCTIONS = `Разметка футаж-кандидатов для канала «ВСЕ НА ФУТБОЛ».

Для каждой пары (тема + ролик YouTube) поставь label:

  1 (good) — взял бы этот ролик в CapCut как футаж/референс ПОД ЭТУ тему
             (пресс-конференция назначения, интервью про событие, официальный момент и т.п.)

  0 (bad)  — мимо: другой сюжет, кликбейт, компиляция драк, голы без связи с новостью,
             «реакция»/фан-шум, просто клуб без героя события

Правила:
- Смотри тему (topic_title / main_event), не только заголовок ролика.
- Официальный хайлайт голов Реала при теме «Зидан — тренер Франции» → обычно 0.
- Пресс-конференция / анонс назначения Зидана → 1.
- Сомневаешься → 0 (ложный good вреднее).

Верни JSON-массив (или JSONL) только с id и label:
[
  {"id":"508:fQSS9nDJoDw","label":1},
  {"id":"508:xxxx","label":0}
]
Все id из footage-for-label.json обязательны.
`;

function uniqueTopics(limit: number): Array<{
  id: number;
  title: string;
  pack_id: number;
  script_json: string;
}> {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT t.id, t.title, p.id AS pack_id, p.script_json
       FROM content_packs p
       JOIN topics t ON t.id = p.topic_id
       ORDER BY p.id DESC
       LIMIT 80`,
    )
    .all() as Array<{ id: number; title: string; pack_id: number; script_json: string }>;

  const seen = new Set<number>();
  const out: typeof rows = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

function heroFromScript(scriptJson: string, title: string): string[] {
  try {
    const s = JSON.parse(scriptJson) as { hook?: string; phrases?: Array<{ text: string }> };
    const blob = [s.hook ?? "", ...(s.phrases ?? []).map((p) => p.text), title].join(" ");
    // грубые якоря — только для запросов калибровки
    const names: string[] = [];
    const known: Array<[RegExp, string]> = [
      [/винисиус/i, "Винисиус Жуниор"],
      [/зидан/i, "Зинедин Зидан"],
      [/кукурель/i, "Марк Кукурелья"],
      [/осимхен/i, "Осимхен"],
      [/кейн/i, "Харри Кейн"],
      [/месси/i, "Лионель Месси"],
      [/инфантино/i, "Джанни Инфантино"],
      [/пирло/i, "Андреа Пирло"],
    ];
    for (const [re, name] of known) {
      if (re.test(blob)) names.push(name);
    }
    return names;
  } catch {
    return [];
  }
}

async function collect(limit: number) {
  mkdirSync(DIR, { recursive: true });
  const config = loadConfig();
  const topics = uniqueTopics(limit);
  const pairs: FootageCalibPair[] = [];
  const seenVideo = new Set<string>();

  const quotaCfg = {
    dailyQuotaUnits: config.footage_scout.daily_quota_units,
    safetyMargin: config.footage_scout.safety_margin,
    maxApiSearchesPerRun: 2,
    minIntervalMs: config.footage_scout.min_interval_ms,
  };

  console.log(`Collect: ${topics.length} тем, без sem-фильтра (только hardPrefilter)`);

  for (const t of topics) {
    let scriptHint = "";
    try {
      const s = JSON.parse(t.script_json) as {
        hook?: string;
        phrases?: Array<{ text: string }>;
      };
      scriptHint = [s.hook ?? "", ...(s.phrases ?? []).map((p) => p.text)].join(" ").slice(0, 500);
    } catch {
      /* ignore */
    }

    const heroNames = heroFromScript(t.script_json, t.title);
    const mainEvent = t.title;
    const teams = extractTeamsFromText(mainEvent, t.title, ...heroNames);
    const topicBlob = [mainEvent, t.title, scriptHint, ...heroNames].join(" ");

    const queries = await planFootageQueries(
      {
        topicType: "event",
        mainEvent,
        heroNames,
        speakerNames: [],
        topicTitle: t.title,
        teams,
        scriptHint,
      },
      config,
    );

    const raw = await searchYoutubeVideos(queries.slice(0, 6), {
      maxPerQuery: 4,
      maxTotal: 14,
      quotaCfg,
    });

    const meta = await fetchVideoMeta(
      raw.map((r) => r.videoId),
      quotaCfg,
    );

    const topicVec = await buildTopicVector({
      mainEvent,
      topicTitle: t.title,
      heroNames,
      scriptHint,
    });

    let kept = 0;
    for (const r of raw) {
      const key = `${t.id}:${r.videoId}`;
      if (seenVideo.has(key)) continue;
      const pre = hardPrefilter(r.title, r.channelTitle, topicBlob);
      if (pre.drop) continue;

      const m = meta.get(r.videoId);
      const description = (r.description || "").slice(0, 800);
      const sem = await semanticRelevance(topicVec, {
        title: r.title,
        description,
        tags: m?.tags ?? [],
        channelTitle: r.channelTitle,
      });

      seenVideo.add(key);
      pairs.push({
        id: key,
        topic_id: t.id,
        pack_id: t.pack_id,
        topic_title: t.title,
        main_event: mainEvent,
        video_id: r.videoId,
        url: r.url,
        title: r.title,
        description: description.slice(0, 400),
        channel: r.channelTitle,
        sem: Number(sem.toFixed(4)),
        label: null,
      });
      kept += 1;
    }
    console.log(`  #${t.id} «${t.title.slice(0, 50)}» → ${kept} пар`);
  }

  pairs.sort((a, b) => a.topic_id - b.topic_id || b.sem - a.sem);

  writeFileSync(PAIRS, pairs.map((p) => JSON.stringify(p)).join("\n") + "\n");
  writeFileSync(
    FOR_LABEL,
    JSON.stringify(
      {
        instructions: INSTRUCTIONS,
        how_to:
          "Скопируй массив pairs, проставь label 0|1, сохрани результат как calib/footage-answer.json (достаточно [{id,label},...]). Затем: npx tsx src/tools/calibrate-footage.ts analyze",
        pairs,
      },
      null,
      2,
    ),
  );

  // шаблон ответа — только id + label:null
  writeFileSync(
    resolve(DIR, "footage-answer.template.json"),
    JSON.stringify(
      pairs.map((p) => ({ id: p.id, label: null as null })),
      null,
      2,
    ),
  );

  console.log(`\nСобрано ${pairs.length} пар`);
  console.log(`  ${FOR_LABEL}`);
  console.log(`  ${resolve(DIR, "footage-answer.template.json")} ← заполни label и сохрани как footage-answer.json`);
}

function loadLabels(path: string): Map<string, 0 | 1> {
  const text = readFileSync(path, "utf8").trim();
  const map = new Map<string, 0 | 1>();
  if (text.startsWith("[")) {
    const arr = JSON.parse(text) as Array<{ id: string; label: number | null }>;
    for (const row of arr) {
      if (row.label === 0 || row.label === 1) map.set(row.id, row.label);
    }
  } else {
    for (const line of text.split("\n").filter(Boolean)) {
      const row = JSON.parse(line) as { id: string; label: number };
      if (row.label === 0 || row.label === 1) map.set(row.id, row.label as 0 | 1);
    }
  }
  return map;
}

function analyze(answerPath: string) {
  if (!existsSync(PAIRS)) {
    console.error("Сначала collect");
    process.exit(1);
  }
  if (!existsSync(answerPath)) {
    console.error(`Нет файла ${answerPath}`);
    process.exit(1);
  }

  const pairs = readFileSync(PAIRS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as FootageCalibPair);
  const labels = loadLabels(answerPath);

  const labeled = pairs.filter((p) => labels.has(p.id));
  if (labeled.length < 20) {
    console.error(`Мало размеченных пар: ${labeled.length}. Нужно ≥20 (лучше 80+).`);
    process.exit(1);
  }

  const goods = labeled.filter((p) => labels.get(p.id) === 1);
  const bads = labeled.filter((p) => labels.get(p.id) === 0);
  console.log(`Размечено: ${labeled.length} (good=${goods.length}, bad=${bads.length})`);

  type Row = { thr: number; tp: number; fp: number; fn: number; precision: number; recall: number; f1: number };
  const rows: Row[] = [];
  for (let thr = 0.6; thr <= 0.92; thr += 0.01) {
    let tp = 0;
    let fp = 0;
    let fn = 0;
    for (const p of labeled) {
      const pred = p.sem >= thr ? 1 : 0;
      const gold = labels.get(p.id)!;
      if (pred === 1 && gold === 1) tp++;
      else if (pred === 1 && gold === 0) fp++;
      else if (pred === 0 && gold === 1) fn++;
    }
    const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
    const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    rows.push({
      thr: Number(thr.toFixed(2)),
      tp,
      fp,
      fn,
      precision: Number(precision.toFixed(3)),
      recall: Number(recall.toFixed(3)),
      f1: Number(f1.toFixed(3)),
    });
  }

  rows.sort((a, b) => b.f1 - a.f1 || b.precision - a.precision);
  const best = rows[0]!;
  console.log("\nТоп порогов по F1:");
  for (const r of rows.slice(0, 8)) {
    console.log(
      `  thr=${r.thr.toFixed(2)}  F1=${r.f1}  P=${r.precision}  R=${r.recall}  tp=${r.tp} fp=${r.fp} fn=${r.fn}`,
    );
  }
  console.log(`\n→ Рекомендация: footage_scout.rel_threshold: ${best.thr}`);
  console.log(`  Прописать в config/default.yaml и перезапустить tg-listen.`);

  writeFileSync(
    resolve(DIR, "footage-threshold-report.json"),
    JSON.stringify({ best, top: rows.slice(0, 15), n_labeled: labeled.length }, null, 2),
  );
}

const cmd = process.argv[2] ?? "help";
const limitArg = process.argv.find((a) => a.startsWith("--limit"));
const limit = limitArg
  ? parseInt(limitArg.split("=")[1] ?? process.argv[process.argv.indexOf(limitArg) + 1]!, 10)
  : 12;

if (cmd === "collect") {
  await collect(Number.isFinite(limit) ? limit : 12);
} else if (cmd === "analyze") {
  const path = process.argv[3] ? resolve(process.argv[3]) : ANSWER;
  analyze(path);
} else {
  console.log(`Usage:
  npx tsx src/tools/calibrate-footage.ts collect [--limit 12]
  npx tsx src/tools/calibrate-footage.ts analyze [calib/footage-answer.json]`);
}
