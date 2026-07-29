-- 001_initial.sql
-- Схема yt-bot: sources, raw_items, topics, content_packs, videos, metrics, insights

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('rss', 'telegram', 'api', 'x', 'transfermarkt')),
  name TEXT NOT NULL,
  url TEXT,
  config_json TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_fetched_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS raw_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id),
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  url TEXT,
  published_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  embedding BLOB,
  cluster_id INTEGER,
  UNIQUE (source_id, external_id)
);

CREATE INDEX IF NOT EXISTS idx_raw_items_cluster ON raw_items(cluster_id);
CREATE INDEX IF NOT EXISTS idx_raw_items_published ON raw_items(published_at);
CREATE INDEX IF NOT EXISTS idx_raw_items_fetched ON raw_items(fetched_at);

CREATE TABLE IF NOT EXISTS topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  raw_item_ids_json TEXT NOT NULL DEFAULT '[]',
  scores_json TEXT,
  total_score REAL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'approved', 'rejected', 'produced', 'published')),
  filter_passed INTEGER,
  filter_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_topics_status ON topics(status);
CREATE INDEX IF NOT EXISTS idx_topics_score ON topics(total_score DESC);
CREATE INDEX IF NOT EXISTS idx_topics_created ON topics(created_at);

CREATE TABLE IF NOT EXISTS content_packs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic_id INTEGER NOT NULL REFERENCES topics(id),
  script_json TEXT NOT NULL,
  titles_json TEXT NOT NULL,
  description TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  pinned_comment TEXT NOT NULL,
  social_post TEXT NOT NULL,
  copyright_warnings_json TEXT,
  model_used TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_content_packs_topic ON content_packs(topic_id);

CREATE TABLE IF NOT EXISTS videos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  youtube_video_id TEXT NOT NULL UNIQUE,
  topic_id INTEGER REFERENCES topics(id),
  content_pack_id INTEGER REFERENCES content_packs(id),
  title_used TEXT NOT NULL,
  published_at TEXT NOT NULL,
  platforms_json TEXT NOT NULL DEFAULT '["youtube"]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_videos_published ON videos(published_at);

CREATE TABLE IF NOT EXISTS metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  video_id INTEGER NOT NULL REFERENCES videos(id),
  snapshot_at TEXT NOT NULL,
  snapshot_label TEXT NOT NULL CHECK (snapshot_label IN ('24h', '48h', '7d')),
  views INTEGER,
  retention_3s REAL,
  avg_view_percentage REAL,
  likes INTEGER,
  comments INTEGER,
  subscribers_gained INTEGER,
  swipe_away REAL,
  raw_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (video_id, snapshot_label)
);

CREATE INDEX IF NOT EXISTS idx_metrics_video ON metrics(video_id);

CREATE TABLE IF NOT EXISTS insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  body TEXT NOT NULL,
  weight_suggestions_json TEXT,
  bible_diff TEXT,
  applied_to_bible INTEGER NOT NULL DEFAULT 0 CHECK (applied_to_bible IN (0, 1)),
  model_used TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Учёт стоимости LLM-вызовов
CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  module TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  meta_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_created ON llm_usage(created_at);

-- Кэш ответов внешних API
CREATE TABLE IF NOT EXISTS api_cache (
  cache_key TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_api_cache_expires ON api_cache(expires_at);

-- Журнал прогонов cron (для алертов и идемпотентности на уровне задачи)
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_name TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'success', 'failed')),
  error TEXT,
  meta_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_job_runs_name ON job_runs(job_name, started_at DESC);
