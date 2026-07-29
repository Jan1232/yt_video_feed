import type Database from "better-sqlite3";
import { embedSemantic, SEMANTIC_DIM } from "../embed/semantic.js";
import { cosineSimilarity } from "../../utils/http.js";
import { getLogger } from "../../logger.js";
import type { TopicType } from "./topic-type.js";

export interface VoiceExampleRow {
  id: number;
  kind: "positive" | "pair";
  topic_type: string | null;
  topic_id: number | null;
  content_pack_id: number | null;
  hook: string | null;
  script_before_json: string | null;
  script_after_json: string;
  owner_note: string | null;
}

function float32ToBuffer(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

function bufferToFloat32(buf: Buffer): Float32Array {
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

export async function savePositiveVoiceExample(
  db: Database.Database,
  opts: {
    topicType?: TopicType | string | null;
    topicId?: number | null;
    contentPackId: number;
    hook: string;
    scriptJson: string;
  },
): Promise<number> {
  const emb = await embedSemantic(`${opts.hook}\n${opts.scriptJson.slice(0, 800)}`);
  const r = db
    .prepare(
      `INSERT INTO voice_examples
        (kind, topic_type, topic_id, content_pack_id, hook, script_after_json, embedding)
       VALUES ('positive', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.topicType ?? null,
      opts.topicId ?? null,
      opts.contentPackId,
      opts.hook,
      opts.scriptJson,
      float32ToBuffer(emb),
    );
  return Number(r.lastInsertRowid);
}

export async function savePairVoiceExample(
  db: Database.Database,
  opts: {
    topicType?: TopicType | string | null;
    topicId?: number | null;
    contentPackId?: number | null;
    hook: string;
    beforeJson: string;
    afterJson: string;
    ownerNote?: string;
  },
): Promise<number> {
  const emb = await embedSemantic(`${opts.hook}\n${opts.afterJson.slice(0, 800)}`);
  const r = db
    .prepare(
      `INSERT INTO voice_examples
        (kind, topic_type, topic_id, content_pack_id, hook, script_before_json, script_after_json, owner_note, embedding)
       VALUES ('pair', ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.topicType ?? null,
      opts.topicId ?? null,
      opts.contentPackId ?? null,
      opts.hook,
      opts.beforeJson,
      opts.afterJson,
      opts.ownerNote ?? null,
      float32ToBuffer(emb),
    );
  return Number(r.lastInsertRowid);
}

/** 2–3 ближайших эталона для Voice-Editor. */
export async function formatFewShotForVoiceEditor(
  db: Database.Database,
  opts: { topicType?: string | null; queryText: string; limit?: number },
): Promise<string> {
  const log = getLogger("voice-examples");
  const limit = opts.limit ?? 3;
  try {
    const rows = db
      .prepare(
        `SELECT id, kind, topic_type, hook, script_before_json, script_after_json, owner_note, embedding
         FROM voice_examples
         WHERE embedding IS NOT NULL
         ORDER BY id DESC
         LIMIT 80`,
      )
      .all() as Array<{
      id: number;
      kind: string;
      topic_type: string | null;
      hook: string | null;
      script_before_json: string | null;
      script_after_json: string;
      owner_note: string | null;
      embedding: Buffer;
    }>;

    if (rows.length === 0) return "";

    const q = await embedSemantic(opts.queryText.slice(0, 1200));
    const scored = rows
      .map((r) => {
        const emb = bufferToFloat32(r.embedding);
        let score = emb.length === q.length ? cosineSimilarity(q, emb) : 0;
        if (opts.topicType && r.topic_type === opts.topicType) score += 0.08;
        return { r, score };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const parts = ["=== FEW-SHOT ЭТАЛОНЫ ГОЛОСА (ближайшие) ==="];
    for (const { r, score } of scored) {
      parts.push(`--- example #${r.id} (${r.kind}, type=${r.topic_type ?? "?"}, cos=${score.toFixed(2)}) ---`);
      if (r.kind === "pair" && r.script_before_json) {
        parts.push("ДО:", r.script_before_json.slice(0, 900));
        parts.push("ПОСЛЕ:", r.script_after_json.slice(0, 900));
        if (r.owner_note) parts.push(`Заметка владельца: ${r.owner_note.slice(0, 300)}`);
      } else {
        parts.push(r.script_after_json.slice(0, 1100));
      }
    }
    return parts.join("\n");
  } catch (err) {
    log.warn({ err }, "few-shot load failed");
    return "";
  }
}

export { SEMANTIC_DIM };
