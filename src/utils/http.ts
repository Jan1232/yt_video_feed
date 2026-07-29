import { createHash } from "node:crypto";

/** Стабильный external_id из URL или заголовка+даты. */
export function makeExternalId(parts: (string | null | undefined)[]): string {
  const raw = parts.filter(Boolean).join("|").toLowerCase().trim();
  return createHash("sha256").update(raw).digest("hex").slice(0, 32);
}

/** Экспоненциальный backoff с джиттером. */
export function backoffMs(attempt: number, baseMs: number, maxMs = 60_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * baseMs);
  return exp + jitter;
}

export async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function withRetries<T>(
  fn: () => Promise<T>,
  opts: {
    maxRetries: number;
    baseMs: number;
    timeoutMs?: number;
    label?: string;
    onRetry?: (err: unknown, attempt: number) => void;
  },
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= opts.maxRetries; attempt++) {
    try {
      if (opts.timeoutMs) {
        return await withTimeout(fn(), opts.timeoutMs, opts.label ?? "request");
      }
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= opts.maxRetries) break;
      opts.onRetry?.(err, attempt);
      await sleep(backoffMs(attempt, opts.baseMs));
    }
  }
  throw lastErr;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout ${ms}ms: ${label}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Косинусная близость двух float32-векторов (как Float32Array или number[]). */
export function cosineSimilarity(a: Float32Array | number[], b: Float32Array | number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function float32ToBuffer(vec: Float32Array): Buffer {
  return Buffer.from(vec.buffer.slice(vec.byteOffset, vec.byteOffset + vec.byteLength));
}

export function bufferToFloat32(buf: Buffer): Float32Array {
  const copy = Buffer.from(buf);
  return new Float32Array(copy.buffer, copy.byteOffset, copy.byteLength / 4);
}
