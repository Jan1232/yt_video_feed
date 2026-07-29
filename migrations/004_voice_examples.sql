-- Few-shot эталоны голоса для Voice-Editor
CREATE TABLE IF NOT EXISTS voice_examples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('positive', 'pair')),
  topic_type TEXT,
  topic_id INTEGER,
  content_pack_id INTEGER,
  hook TEXT,
  script_before_json TEXT,
  script_after_json TEXT NOT NULL,
  owner_note TEXT,
  embedding BLOB,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_voice_examples_type ON voice_examples(topic_type, kind);
