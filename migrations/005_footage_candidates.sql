-- 005_footage_candidates.sql
-- Кандидаты футажа/фона по контент-пакету (разведчик, без скачивания)

CREATE TABLE IF NOT EXISTS footage_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_pack_id INTEGER NOT NULL REFERENCES content_packs(id),
  topic_id INTEGER NOT NULL REFERENCES topics(id),
  video_id TEXT NOT NULL,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  channel_title TEXT,
  channel_id TEXT,
  published_at TEXT,
  duration_sec INTEGER,
  risk TEXT NOT NULL CHECK (risk IN ('green', 'yellow', 'red')),
  risk_reason TEXT,
  source_kind TEXT NOT NULL DEFAULT 'unknown'
    CHECK (source_kind IN ('official', 'news', 'fan', 'unknown')),
  query_used TEXT,
  rank_score REAL NOT NULL DEFAULT 0,
  meta_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (content_pack_id, video_id)
);

CREATE INDEX IF NOT EXISTS idx_footage_pack ON footage_candidates(content_pack_id);
CREATE INDEX IF NOT EXISTS idx_footage_topic ON footage_candidates(topic_id);
