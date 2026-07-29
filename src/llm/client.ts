import { getDb } from "../db/index.js";
import { loadConfig, getEnv } from "../config.js";
import { getLogger } from "../logger.js";
import { withTimeout } from "../utils/http.js";

export type LlmRole = "system" | "user" | "assistant";

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface ChatCompletionOptions {
  module: string;
  model?: string;
  messages: LlmMessage[];
  maxTokens?: number;
  temperature?: number;
  /** Не писать в llm_usage (тесты) */
  skipUsageLog?: boolean;
}

export interface ChatCompletionResult {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  raw: unknown;
}

interface OpenAiChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message?: string; type?: string };
}

/** Грубая оценка USD для учёта (OAuth ChatGPT — реальная биллинг-модель иная). */
function estimateCostUsd(model: string, input: number, output: number): number {
  // placeholder rates; уточним когда будет Platform API
  const isStrong = /gpt-5\.6|sol|opus|strong/i.test(model);
  const inRate = isStrong ? 5 / 1_000_000 : 0.5 / 1_000_000;
  const outRate = isStrong ? 15 / 1_000_000 : 1.5 / 1_000_000;
  return input * inRate + output * outRate;
}

export function recordLlmUsage(opts: {
  module: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  meta?: unknown;
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO llm_usage (module, model, input_tokens, output_tokens, cost_usd, meta_json)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    opts.module,
    opts.model,
    opts.inputTokens,
    opts.outputTokens,
    opts.costUsd ?? null,
    opts.meta ? JSON.stringify(opts.meta) : null,
  );
}

let lastCallAt = 0;

async function respectRpm(rpm: number): Promise<void> {
  if (rpm <= 0) return;
  const minInterval = Math.ceil(60_000 / rpm);
  const wait = lastCallAt + minInterval - Date.now();
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, wait));
  }
  lastCallAt = Date.now();
}

/**
 * Chat Completions через OpenClaw Gateway (OpenAI-compatible).
 * Модель API: только `openclaw` или `openclaw/<agentId>`.
 * Бэкенд ChatGPT + прокси настраиваются в OpenClaw / xray.
 */
export async function chatCompletion(
  opts: ChatCompletionOptions,
): Promise<ChatCompletionResult> {
  const log = getLogger("llm");
  const config = loadConfig();
  const env = getEnv();

  if (!env.openclawApiKey) {
    throw new Error(
      "OPENCLAW_API_KEY пуст. Скопируйте /root/.openclaw/gateway.token в .env или положите файл.",
    );
  }

  const model = opts.model ?? env.openclawModel ?? config.llm.strong_model;
  const maxTokens = opts.maxTokens ?? config.llm.max_tokens_strong;
  const url = `${env.openclawBaseUrl}/chat/completions`;

  await respectRpm(config.rate_limits.llm_rpm);

  const body = {
    model,
    messages: opts.messages,
    max_tokens: maxTokens,
    temperature: opts.temperature ?? 0.3,
  };

  log.info({ module: opts.module, model, url: env.openclawBaseUrl }, "llm request");

  const fetchPromise = fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.openclawApiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const res = await withTimeout(
    fetchPromise,
    config.llm.request_timeout_ms ?? 120_000,
    `llm:${opts.module}`,
  );

  const text = await res.text();
  let data: OpenAiChatResponse;
  try {
    data = JSON.parse(text) as OpenAiChatResponse;
  } catch {
    throw new Error(`OpenClaw non-JSON ${res.status}: ${text.slice(0, 200)}`);
  }

  if (!res.ok || data.error) {
    const msg = data.error?.message ?? text.slice(0, 300);
    throw new Error(`OpenClaw LLM error ${res.status}: ${msg}`);
  }

  const content = data.choices?.[0]?.message?.content?.trim() ?? "";
  const inputTokens = data.usage?.prompt_tokens ?? 0;
  const outputTokens = data.usage?.completion_tokens ?? 0;
  const usedModel = data.model ?? model;
  const costUsd = estimateCostUsd(usedModel, inputTokens, outputTokens);

  if (!opts.skipUsageLog) {
    try {
      recordLlmUsage({
        module: opts.module,
        model: usedModel,
        inputTokens,
        outputTokens,
        costUsd,
        meta: { id: data.id, finish: data.choices?.[0]?.finish_reason },
      });
    } catch (err) {
      log.warn({ err }, "failed to record llm_usage");
    }
  }

  log.info(
    { module: opts.module, model: usedModel, inputTokens, outputTokens, costUsd },
    "llm ok",
  );

  return {
    content,
    model: usedModel,
    inputTokens,
    outputTokens,
    raw: data,
  };
}

/** Короткая проверка связи с OpenClaw / ChatGPT. */
export async function llmPing(): Promise<{
  ok: boolean;
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}> {
  const result = await chatCompletion({
    module: "llm-ping",
    model: getEnv().openclawModel,
    messages: [
      {
        role: "user",
        content: "Reply with exactly one word: PONG",
      },
    ],
    maxTokens: 16,
    temperature: 0,
  });

  return {
    ok: /pong/i.test(result.content),
    content: result.content,
    model: result.model,
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
  };
}
