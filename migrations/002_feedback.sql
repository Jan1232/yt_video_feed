-- 002_feedback.sql
-- Фидбек владельца из Telegram → обучение промптов

CREATE TABLE IF NOT EXISTS owner_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL
    CHECK (kind IN (
      'topic_reject',
      'topic_approve_note',
      'script_ok',
      'script_edit',
      'script_rewrite'
    )),
  topic_id INTEGER REFERENCES topics(id),
  content_pack_id INTEGER REFERENCES content_packs(id),
  tags_json TEXT NOT NULL DEFAULT '[]',
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_owner_feedback_kind ON owner_feedback(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_owner_feedback_topic ON owner_feedback(topic_id);

-- Ожидание текстового реплая от владельца (один pending на chat)
CREATE TABLE IF NOT EXISTS pending_tg_replies (
  chat_id TEXT NOT NULL PRIMARY KEY,
  user_id INTEGER,
  kind TEXT NOT NULL
    CHECK (kind IN ('topic_reject', 'script_edit', 'script_rewrite')),
  topic_id INTEGER,
  content_pack_id INTEGER,
  prompt_message_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
