/**
 * Семантические эмбеддинги для voice-check и few-shot.
 * Primary: @xenova/transformers (paraphrase-multilingual-MiniLM-L12-v2).
 * Fallback: char n-gram hashing (лучше мешка слов для парафразов).
 *
 * НЕ заменяет football-news/embed.ts (256-dim hashing в БД raw_items).
 */
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { getLogger } from "../../logger.js";
import { cosineSimilarity } from "../../utils/http.js";
import { PROJECT_ROOT } from "../../config.js";

export const SEMANTIC_DIM = 384;

type Extractor = (
  text: string,
  opts: { pooling: string; normalize: boolean },
) => Promise<{ data: Float32Array | number[] }>;

let extractorPromise: Promise<Extractor | null> | null = null;
let useFallbackOnly = false;

async function loadExtractor(): Promise<Extractor | null> {
  if (useFallbackOnly) return null;
  try {
    const cacheDir = resolve(PROJECT_ROOT, "data/models");
    mkdirSync(cacheDir, { recursive: true });
    const { pipeline, env } = await import("@xenova/transformers");
    env.cacheDir = cacheDir;
    env.allowLocalModels = true;
    const pipe = await pipeline(
      "feature-extraction",
      "Xenova/multilingual-e5-small",
    );
    getLogger("semantic-embed").info("xenova multilingual-e5-small loaded");
    return pipe as unknown as Extractor;
  } catch (err) {
    getLogger("semantic-embed").warn({ err }, "xenova load failed — n-gram fallback");
    useFallbackOnly = true;
    return null;
  }
}

function getExtractor(): Promise<Extractor | null> {
  if (!extractorPromise) extractorPromise = loadExtractor();
  return extractorPromise;
}

/** Char 3-gram hashing — запасной семантический костыль. */
export function embedNgram(text: string, dim = SEMANTIC_DIM): Float32Array {
  const vec = new Float32Array(dim);
  const norm = text
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return vec;
  const compact = ` ${norm} `;
  for (let i = 0; i < compact.length - 2; i++) {
    const gram = compact.slice(i, i + 3);
    let h = 2166136261;
    for (let j = 0; j < gram.length; j++) {
      h ^= gram.charCodeAt(j);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    const sign = h & 1 ? 1 : -1;
    vec[idx]! += sign;
  }
  // лёгкий вес слов
  for (const w of norm.split(" ").filter((x) => x.length > 2)) {
    let h = 2166136261;
    for (let j = 0; j < w.length; j++) {
      h ^= w.charCodeAt(j);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    vec[idx]! += 2;
  }
  let n = 0;
  for (let i = 0; i < dim; i++) n += vec[i]! * vec[i]!;
  n = Math.sqrt(n);
  if (n > 0) for (let i = 0; i < dim; i++) vec[i]! /= n;
  return vec;
}

export async function embedSemantic(text: string): Promise<Float32Array> {
  const trimmed = text.replace(/\s+/g, " ").trim().slice(0, 2000);
  if (!trimmed) return new Float32Array(SEMANTIC_DIM);
  const ex = await getExtractor();
  if (!ex) return embedNgram(trimmed);
  try {
    // e5: одинаковый префикс для симметричного сравнения фраз
    const out = await ex(`query: ${trimmed}`, { pooling: "mean", normalize: true });
    const data = out.data;
    return data instanceof Float32Array ? data : new Float32Array(data);
  } catch (err) {
    getLogger("semantic-embed").warn({ err }, "embed failed — n-gram");
    return embedNgram(trimmed);
  }
}

export async function semanticCosine(a: string, b: string): Promise<number> {
  const [va, vb] = await Promise.all([embedSemantic(a), embedSemantic(b)]);
  return cosineSimilarity(va, vb);
}

/** Прогрев модели при старте (необязательно). */
export async function warmupSemanticEmbed(): Promise<void> {
  await embedSemantic("прогрев модели эмбеддингов");
}
