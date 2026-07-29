/** Локальный hashing-эмбеддинг (без API). Достаточно для RSS-дедупа заголовков. */

const DIM = 256;

function hashToken(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Нормализация: lower, ё→е, только буквы/цифры/пробел. */
export function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const STOPWORDS = new Set([
  "на",
  "в",
  "и",
  "с",
  "по",
  "из",
  "за",
  "что",
  "это",
  "при",
  "для",
  "как",
  "от",
  "до",
  "не",
  "а",
  "о",
  "у",
  "к",
  "же",
  "бы",
  "ли",
  "или",
  "но",
  "уже",
  "его",
  "ее",
  "их",
  "он",
  "она",
  "они",
  "был",
  "была",
  "были",
  "будет",
  "также",
  "после",
  "перед",
  "через",
  "между",
  "the",
  "a",
  "an",
  "of",
  "to",
  "in",
  "on",
  "for",
  "and",
  "with",
  "from",
]);

/** Значимые токены для Jaccard-склейки дублей. */
export function contentTokens(title: string, body?: string | null): Set<string> {
  const text = normalizeText(`${title} ${(body ?? "").slice(0, 240)}`);
  const words: string[] = [];
  for (const w of text.split(" ")) {
    if (w.length < 3) continue;
    if (STOPWORDS.has(w)) continue;
    words.push(w);
  }
  const out = new Set<string>();
  for (const w of words) {
    out.add(w);
    if (w.length >= 6) out.add(w.slice(0, Math.max(4, w.length - 2)));
  }
  // биграммы: «камп ноу», «погиб рабочий» — ловят одну новость при разном wording
  for (let i = 0; i < words.length - 1; i++) {
    out.add(`${words[i]}_${words[i + 1]}`);
  }
  return out;
}

export function jaccardTokens(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Dice + containment — устойчивее Jaccard на заголовках разной длины. */
export function overlapScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const dice = (2 * inter) / (a.size + b.size);
  const containment = inter / Math.min(a.size, b.size);
  return Math.max(dice, containment * 0.85);
}

function tokens(text: string): string[] {
  const norm = normalizeText(text);
  if (!norm) return [];
  const words = norm.split(" ").filter((w) => w.length > 1);
  const grams: string[] = [];
  // character bigrams для устойчивости к мелким отличиям заголовков
  const compact = norm.replace(/\s/g, "");
  for (let i = 0; i < compact.length - 1; i++) {
    grams.push(compact.slice(i, i + 2));
  }
  return [...words, ...grams];
}

/** L2-нормализованный Float32Array размерности DIM. */
export function embedText(text: string): Float32Array {
  const vec = new Float32Array(DIM);
  const toks = tokens(text);
  if (toks.length === 0) return vec;

  for (const t of toks) {
    const h = hashToken(t);
    const idx = h % DIM;
    const sign = h & 1 ? 1 : -1;
    vec[idx]! += sign;
  }

  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += vec[i]! * vec[i]!;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < DIM; i++) vec[i]! /= norm;
  }
  return vec;
}

/** Текст для эмбеддинга: заголовок + первый абзац, обрезка по maxChars. */
export function buildEmbedInput(title: string, body: string | null | undefined, maxChars: number): string {
  const firstPara = (body ?? "")
    .replace(/<[^>]+>/g, " ")
    .split(/\n+/)
    .map((s) => s.trim())
    .find((s) => s.length > 0) ?? "";
  const combined = `${title.trim()}. ${firstPara}`.trim();
  return combined.slice(0, maxChars);
}

export const EMBED_DIM = DIM;
