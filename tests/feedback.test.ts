import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { closeDb, migrate, openDb } from "../src/db/index.js";
import {
  clearPendingReply,
  formatOwnerLessonsForPrompt,
  getPendingReply,
  insertFeedback,
  setPendingReply,
} from "../src/modules/feedback/index.js";

describe("owner feedback", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yt-fb-"));
    dbPath = join(dir, "t.db");
    process.env.DB_PATH = dbPath;
    closeDb();
    openDb(dbPath);
    migrate(dbPath);
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.DB_PATH;
  });

  it("stores feedback and formats lessons", () => {
    const db = openDb(dbPath);
    insertFeedback(db, {
      kind: "topic_reject",
      topicId: null,
      tags: ["ретро"],
      comment: "интервью про 2019 — не новость",
    });
    insertFeedback(db, {
      kind: "script_edit",
      comment: "убрать кликбейт в хуке",
    });
    const text = formatOwnerLessonsForPrompt(db, { maxChars: 2000 });
    expect(text).toContain("topic_reject");
    expect(text).toContain("интервью про 2019");
    expect(text).toContain("убрать кликбейт");
  });

  it("pending reply upsert per chat", () => {
    const db = openDb(dbPath);
    setPendingReply(db, {
      chatId: 123,
      kind: "topic_reject",
      topicId: 7,
    });
    setPendingReply(db, {
      chatId: 123,
      kind: "script_rewrite",
      topicId: 8,
      contentPackId: 2,
    });
    const p = getPendingReply(db, 123);
    expect(p?.kind).toBe("script_rewrite");
    expect(p?.topic_id).toBe(8);
    clearPendingReply(db, 123);
    expect(getPendingReply(db, 123)).toBeUndefined();
  });
});
