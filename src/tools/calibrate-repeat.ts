/**
 * Калибровка порогов block_repeat по типам тем.
 *
 *   npx tsx src/tools/calibrate-repeat.ts collect
 *   npx tsx src/tools/calibrate-repeat.ts export   → calib/for-llm.json (+ чанки)
 *   # отдать for-llm*.json нейронке → получить labels.jsonl
 *   npx tsx src/tools/calibrate-repeat.ts import [labels.jsonl]
 *   npx tsx src/tools/calibrate-repeat.ts analyze
 *   npx tsx src/tools/calibrate-repeat.ts label    → ручная разметка (запасной путь)
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { getDb } from "../db/index.js";
import { embedNgram, embedSemantic } from "../modules/embed/semantic.js";
import { cosineSimilarity } from "../utils/http.js";
import { PROJECT_ROOT } from "../config.js";

const DIR = resolve(PROJECT_ROOT, "calib");
const PAIRS = resolve(DIR, "pairs.jsonl");
const EXPORT = resolve(DIR, "for-llm.json");
const LABELS = resolve(DIR, "labels.jsonl");
const CHUNK = 80;

const LABEL_INSTRUCTIONS = `Ты размечаешь пары фраз из YouTube Shorts про футбол.

Задача: для каждой пары решить — это ПОВТОР одной мысли (одна идея двумя формулировками) или РАЗНЫЕ мысли.

label = 1 (повтор): смысл один, просто перефразировано.
  Пример: «три месяца без зарплаты» vs «клуб ему не платит уже три месяца».

label = 0 (разные): разные факты/ходы/функции, даже если тема одна.
  Пример: хук про конфликт vs блок про трансфер за €75 млн.
  Пример: конфликт vs статистика 33/22/8.
  Пример: любой блок vs CTA («залетайте в телегу»).

Правила:
- Одна тема (один герой/скандал) ≠ повтор. Смотри на мысль, не на тему.
- Хук + развитие обычно 0, если блок добавляет новый факт.
- Сомневаешься → 0 (ложные повторы вреднее пропущенных).

Верни ТОЛЬКО JSONL, по строке на пару, без markdown:
{"id":"...","label":0}
{"id":"...","label":1}
Все id из входного списка обязательны.`;

interface Pair {
  id: string;
  topic_type: string;
  a: string;
  b: string;
  semantic: number;
  lex: number;
  label?: 0 | 1;
}

function guessType(title: string): string {
  const t = title.toLowerCase();
  if (/трансфер|переход|млн|€|\$|контракт|отступн/.test(t)) return "transfer";
  if (/вар|судь|пенальти|скандал|неблагодарн|конфликт|зарплат/.test(t)) return "scandal";
  if (/рекорд|голов|статистик|цифр/.test(t)) return "number";
  if (/сказал|заявил|считает|вердикт|«/.test(t)) return "verdict";
  if (/схем|тактик|разбор/.test(t)) return "tactical";
  return "event";
}

async function collect() {
  mkdirSync(DIR, { recursive: true });
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT cp.id AS pack_id, cp.script_json, t.title
       FROM content_packs cp JOIN topics t ON t.id = cp.topic_id
       ORDER BY cp.id DESC LIMIT 200`,
    )
    .all() as Array<{ pack_id: number; script_json: string; title: string }>;

  const out: Pair[] = [];
  for (const row of rows) {
    let script: { phrases?: Array<{ text: string }> };
    try {
      script = JSON.parse(row.script_json);
    } catch {
      continue;
    }
    const phrases = (script.phrases ?? []).map((p) => p.text).filter(Boolean);
    if (phrases.length < 2) continue;
    const type = guessType(row.title);
    const semVecs = await Promise.all(phrases.map((t) => embedSemantic(t)));
    const lexVecs = phrases.map((t) => embedNgram(t));
    for (let i = 0; i < phrases.length; i++) {
      for (let j = i + 1; j < phrases.length; j++) {
        const semantic = cosineSimilarity(semVecs[i]!, semVecs[j]!);
        const lex = cosineSimilarity(lexVecs[i]!, lexVecs[j]!);
        if (semantic < 0.75) continue;
        out.push({
          id: `${row.pack_id}:${i}:${j}`,
          topic_type: type,
          a: phrases[i]!,
          b: phrases[j]!,
          semantic,
          lex,
        });
      }
    }
  }
  writeFileSync(PAIRS, out.map((p) => JSON.stringify(p)).join("\n") + "\n");
  console.log(`Собрано ${out.length} подозрительных пар (semantic≥0.75) → ${PAIRS}`);
  console.log("Дальше: npx tsx src/tools/calibrate-repeat.ts export");
}

function loadPairs(): Pair[] {
  if (!existsSync(PAIRS)) {
    console.error("Сначала: collect");
    process.exit(1);
  }
  return readFileSync(PAIRS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Pair);
}

/** Выгрузка для внешней LLM: один файл + чанки по CHUNK пар. */
function exportForLlm() {
  const pairs = loadPairs().filter((p) => p.label === undefined);
  mkdirSync(DIR, { recursive: true });

  const payload = {
    instructions: LABEL_INSTRUCTIONS,
    output_format: '{"id":"<pair_id>","label":0|1}',
    pairs: pairs.map((p) => ({
      id: p.id,
      topic_type: p.topic_type,
      semantic: Number(p.semantic.toFixed(3)),
      lex: Number(p.lex.toFixed(3)),
      a: p.a,
      b: p.b,
    })),
  };
  writeFileSync(EXPORT, JSON.stringify(payload, null, 2) + "\n");

  let chunks = 0;
  for (let i = 0; i < pairs.length; i += CHUNK) {
    const slice = pairs.slice(i, i + CHUNK);
    const n = Math.floor(i / CHUNK) + 1;
    const chunkPath = resolve(DIR, `for-llm-part${n}.json`);
    writeFileSync(
      chunkPath,
      JSON.stringify(
        {
          instructions: LABEL_INSTRUCTIONS,
          part: n,
          total_parts: Math.ceil(pairs.length / CHUNK),
          output_format: '{"id":"<pair_id>","label":0|1}',
          pairs: slice.map((p) => ({
            id: p.id,
            topic_type: p.topic_type,
            semantic: Number(p.semantic.toFixed(3)),
            lex: Number(p.lex.toFixed(3)),
            a: p.a,
            b: p.b,
          })),
        },
        null,
        2,
      ) + "\n",
    );
    chunks++;
  }

  // Компактный JSONL без инструкций — если модель ест сырые строки
  writeFileSync(
    resolve(DIR, "for-llm-pairs.jsonl"),
    pairs
      .map((p) =>
        JSON.stringify({
          id: p.id,
          topic_type: p.topic_type,
          semantic: Number(p.semantic.toFixed(3)),
          lex: Number(p.lex.toFixed(3)),
          a: p.a,
          b: p.b,
        }),
      )
      .join("\n") + "\n",
  );

  console.log(`Выгружено ${pairs.length} пар без разметки:`);
  console.log(`  ${EXPORT}  (весь набор)`);
  console.log(`  ${resolve(DIR, "for-llm-part1.json")} … part${chunks}.json  (по ${CHUNK})`);
  console.log(`  ${resolve(DIR, "for-llm-pairs.jsonl")}`);
  console.log("");
  console.log("Отдай нейронке part-файлы (надежнее: по одному). Ответ сохрани в calib/labels.jsonl");
  console.log("Потом: npx tsx src/tools/calibrate-repeat.ts import");
}

/** Импорт labels.jsonl → вписать label в pairs.jsonl */
function importLabels(pathArg?: string) {
  const labelsPath = pathArg ? resolve(pathArg) : LABELS;
  if (!existsSync(labelsPath)) {
    console.error(`Нет файла: ${labelsPath}`);
    console.error("Ожидается JSONL: {\"id\":\"...\",\"label\":0|1}");
    process.exit(1);
  }

  const pairs = loadPairs();
  const byId = new Map(pairs.map((p) => [p.id, p]));
  let applied = 0;
  let unknown = 0;
  let bad = 0;

  const raw = readFileSync(labelsPath, "utf8").trim();
  // Поддержка: чистый JSONL, или JSON-массив, или markdown-обёртка
  let rows: Array<{ id: string; label: number }> = [];
  try {
    if (raw.startsWith("[")) {
      rows = JSON.parse(raw) as Array<{ id: string; label: number }>;
    } else {
      const cleaned = raw
        .replace(/^```(?:jsonl?|json)?\s*/i, "")
        .replace(/\s*```$/i, "");
      for (const line of cleaned.split("\n")) {
        const t = line.trim();
        if (!t || t.startsWith("//") || t.startsWith("#")) continue;
        // вытащить объект из строки с мусором
        const m = t.match(/\{[\s\S]*\}/);
        if (!m) continue;
        rows.push(JSON.parse(m[0]) as { id: string; label: number });
      }
    }
  } catch (e) {
    console.error("Не разобрал labels:", e);
    process.exit(1);
  }

  for (const row of rows) {
    if (!row?.id || (row.label !== 0 && row.label !== 1)) {
      bad++;
      continue;
    }
    const p = byId.get(row.id);
    if (!p) {
      unknown++;
      continue;
    }
    p.label = row.label as 0 | 1;
    applied++;
  }

  writeFileSync(PAIRS, pairs.map((p) => JSON.stringify(p)).join("\n") + "\n");
  const totalLabeled = pairs.filter((p) => p.label !== undefined).length;
  console.log(
    `Импорт: применено ${applied}, неизвестных id ${unknown}, битых строк ${bad}`,
  );
  console.log(`В pairs.jsonl размечено: ${totalLabeled}/${pairs.length}`);
  console.log("Дальше: npx tsx src/tools/calibrate-repeat.ts analyze");
}

async function label() {
  if (!existsSync(PAIRS)) {
    console.error("Сначала: collect");
    process.exit(1);
  }
  const pairs: Pair[] = readFileSync(PAIRS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Pair);
  const rl = createInterface({ input, output });
  for (const p of pairs) {
    if (p.label !== undefined) continue;
    console.log(`\n[${p.topic_type}] semantic=${p.semantic.toFixed(3)} lex=${p.lex.toFixed(3)}`);
    console.log(`  A: ${p.a}`);
    console.log(`  B: ${p.b}`);
    const ans = (await rl.question("Повтор одной мысли? [y]/n/skip/quit: ")).trim().toLowerCase();
    if (ans === "quit" || ans === "q") break;
    if (ans === "skip" || ans === "s") continue;
    p.label = ans === "n" ? 0 : 1;
  }
  rl.close();
  writeFileSync(PAIRS, pairs.map((p) => JSON.stringify(p)).join("\n") + "\n");
  console.log(
    `\nРазмечено ${pairs.filter((p) => p.label !== undefined).length}/${pairs.length}`,
  );
}

function analyze() {
  if (!existsSync(PAIRS)) {
    console.error("Сначала: collect + label");
    process.exit(1);
  }
  const pairs: Pair[] = readFileSync(PAIRS, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Pair)
    .filter((p) => p.label !== undefined);

  const byType = new Map<string, Pair[]>();
  for (const p of pairs) {
    const arr = byType.get(p.topic_type) ?? [];
    arr.push(p);
    byType.set(p.topic_type, arr);
  }

  console.log(`\nВсего размечено: ${pairs.length}\n`);
  console.log("// Вставь в REPEAT_THRESHOLDS (voice-postcheck.ts):\n");
  console.log("export const REPEAT_THRESHOLDS = {");
  for (const [type, arr] of byType) {
    const pos = arr.filter((p) => p.label === 1);
    const neg = arr.filter((p) => p.label === 0);
    if (pos.length < 3 || neg.length < 3) {
      console.log(`  // [${type}] мало данных (повтор=${pos.length}, разные=${neg.length})`);
      continue;
    }
    let best = { semTh: 0.88, lexTh: 0.22, score: -Infinity, tp: 0, fp: 0, fn: 0 };
    for (let s = 0.8; s <= 0.97; s += 0.01) {
      for (let lx = 0.1; lx <= 0.4; lx += 0.02) {
        let tp = 0;
        let fp = 0;
        let fn = 0;
        for (const p of arr) {
          const flagged = p.semantic >= s && p.lex >= lx;
          if (flagged && p.label === 1) tp++;
          else if (flagged && p.label === 0) fp++;
          else if (!flagged && p.label === 1) fn++;
        }
        const prec = tp / (tp + fp || 1);
        const rec = tp / (tp + fn || 1);
        const f1 = (2 * prec * rec) / (prec + rec || 1);
        const score = f1 - fp * 0.02;
        if (score > best.score) best = { semTh: s, lexTh: lx, score, tp, fp, fn };
      }
    }
    console.log(
      `  ${type}: { sem: ${best.semTh.toFixed(2)}, lex: ${best.lexTh.toFixed(2)} },` +
        ` // поймано ${best.tp}/${pos.length}, ложных ${best.fp}, упущено ${best.fn}`,
    );
  }
  console.log("};\n");
}

const cmd = process.argv[2];
if (cmd === "collect") await collect();
else if (cmd === "export") exportForLlm();
else if (cmd === "import") importLabels(process.argv[3]);
else if (cmd === "label") await label();
else if (cmd === "analyze") analyze();
else {
  console.log("Использование: collect | export | import [file] | label | analyze");
  process.exit(1);
}
