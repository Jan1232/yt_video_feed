-- 006_content_kind.sql
-- Ось content_kind: news (по умолчанию) | edit | quiz. Не трогает TOPIC_TYPES.

ALTER TABLE topics ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'news';
ALTER TABLE content_packs ADD COLUMN content_kind TEXT NOT NULL DEFAULT 'news';

CREATE INDEX IF NOT EXISTS idx_topics_content_kind ON topics(content_kind);
