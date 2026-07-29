import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb, migrate, getDb } from "../src/db/index.js";
import { chatCompletion } from "../src/llm/client.js";

describe("llm client", () => {
  let dir: string;
  let dbPath: string;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yt-bot-llm-"));
    dbPath = join(dir, "test.db");
    process.env.NODE_ENV = "test";
    process.env.OPENCLAW_API_KEY = "test-token";
    process.env.OPENCLAW_BASE_URL = "http://127.0.0.1:18789/v1";
    openDb(dbPath);
    migrate(dbPath);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    closeDb();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("parses chat completion and writes llm_usage", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          id: "chatcmpl_test",
          model: "openclaw/default",
          choices: [{ message: { role: "assistant", content: "PONG" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ) as typeof fetch;

    const result = await chatCompletion({
      module: "test",
      messages: [{ role: "user", content: "hi" }],
      maxTokens: 16,
    });

    expect(result.content).toBe("PONG");
    expect(result.inputTokens).toBe(10);
    expect(result.outputTokens).toBe(2);

    const row = getDb()
      .prepare(`SELECT module, model, input_tokens, output_tokens FROM llm_usage ORDER BY id DESC LIMIT 1`)
      .get() as {
      module: string;
      model: string;
      input_tokens: number;
      output_tokens: number;
    };
    expect(row.module).toBe("test");
    expect(row.model).toBe("openclaw/default");
    expect(row.input_tokens).toBe(10);
  });
});
