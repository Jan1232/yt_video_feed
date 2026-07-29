/**
 * Прогон desk с метриками voice round-0.
 *   npx tsx src/tools/desk-probe.ts 227 48 18
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { runScriptDesk } from "../modules/script-desk/index.js";
import { getDb } from "../db/index.js";
import { PROJECT_ROOT } from "../config.js";

const ids = process.argv
  .slice(2)
  .map((x) => parseInt(x, 10))
  .filter((n) => n > 0);
if (ids.length === 0) {
  console.error("Usage: npx tsx src/tools/desk-probe.ts <topicId>...");
  process.exit(1);
}

const outDir = resolve(PROJECT_ROOT, "calib");
mkdirSync(outDir, { recursive: true });
const summary: unknown[] = [];

for (const topicId of ids) {
  console.log(`\n${"=".repeat(60)}\nDESK PROBE topic #${topicId}\n${"=".repeat(60)}\n`);
  const r = await runScriptDesk({ topicId, forceRegenerate: true, skipTelegram: true });
  if (!r.ok || !r.script?.contentPackId) {
    console.log("\n--- METRICS ---");
    console.log(JSON.stringify({ topicId, ok: r.ok, reason: r.reason }, null, 2));
    summary.push({ topicId, ok: r.ok, reason: r.reason });
    continue;
  }

  const db = getDb();
  const row = db
    .prepare(`SELECT script_json FROM content_packs WHERE id = ?`)
    .get(r.script.contentPackId) as { script_json: string };
  const script = JSON.parse(row.script_json) as {
    hook?: string;
    phrases?: Array<{ text: string }>;
    cta?: string;
  };
  const phrases = (script.phrases ?? []).map((p) => p.text);
  const voice = [script.hook ?? "", ...phrases, script.cta ?? ""].join("\n");
  const fullNames = (r.meat?.hero_names ?? []).filter((n) => n.trim().split(/\s+/).length >= 2);
  const nameCounts = Object.fromEntries(
    fullNames.map((n) => [
      n,
      (voice.match(new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi")) ?? []).length,
    ]),
  );

  const entry = {
    topicId,
    title: (db.prepare(`SELECT title FROM topics WHERE id=?`).get(topicId) as { title: string })
      ?.title,
    topicType: r.meat?.topic_type,
    packId: r.script.contentPackId,
    voicePassRound0: r.voicePassRound0,
    voiceRound0FailCodes: r.voiceRound0FailCodes,
    voiceEditorRounds: r.voiceEditorRounds,
    voiceFailsFinal: r.voiceFails?.map((f) => f.code) ?? [],
    fullNameCounts: nameCounts,
    block1EqualsHook: phrases[0] === script.hook,
    hook: script.hook,
    phrases,
    cta: script.cta,
  };
  summary.push(entry);
  console.log("\n--- METRICS ---");
  console.log(
    JSON.stringify(
      {
        topicId,
        topicType: entry.topicType,
        voicePassRound0: entry.voicePassRound0,
        voiceRound0FailCodes: entry.voiceRound0FailCodes,
        voiceEditorRounds: entry.voiceEditorRounds,
        voiceFailsFinal: entry.voiceFailsFinal,
        fullNameCounts: entry.fullNameCounts,
        block1EqualsHook: entry.block1EqualsHook,
      },
      null,
      2,
    ),
  );
  console.log("\n--- HOOK ---\n" + script.hook);
  console.log("\n--- PHRASES ---");
  phrases.forEach((t, i) => console.log(`[${i + 1}] ${t}`));
}

const outPath = resolve(outDir, `desk-probe-${Date.now()}.json`);
writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n");
console.log(`\n\nСводка → ${outPath}`);
console.log("\n=== ROUND-0 PASS RATE ===");
const runnable = summary.filter((s) => (s as { voicePassRound0?: boolean }).voicePassRound0 !== undefined);
const pass = runnable.filter((s) => (s as { voicePassRound0?: boolean }).voicePassRound0).length;
console.log(`${pass}/${runnable.length} (из ${summary.length} запрошенных)`);
