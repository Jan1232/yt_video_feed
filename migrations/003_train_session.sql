-- 003_train_session.sql
-- Последовательная калибровка: одна новость → фидбек → следующая

CREATE TABLE IF NOT EXISTS train_sessions (
  chat_id TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  queue_json TEXT NOT NULL DEFAULT '[]',
  cursor INTEGER NOT NULL DEFAULT 0,
  reviewed INTEGER NOT NULL DEFAULT 0,
  current_topic_id INTEGER,
  current_cluster_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
