export type SourceType = "rss" | "telegram" | "api" | "x" | "transfermarkt";

export type TopicStatus = "new" | "approved" | "rejected" | "produced" | "published";

export type SnapshotLabel = "24h" | "48h" | "7d";

export interface SourceRow {
  id: number;
  source_key: string;
  type: SourceType;
  name: string;
  url: string | null;
  config_json: string | null;
  active: number;
  last_fetched_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface RawItemRow {
  id: number;
  source_id: number;
  external_id: string;
  title: string;
  body: string | null;
  url: string | null;
  published_at: string | null;
  fetched_at: string;
  embedding: Buffer | null;
  cluster_id: number | null;
}

export interface TopicScores {
  hook: number;
  freshness: number;
  reach: number;
  controversy: number;
  footage: number;
  saturation: number;
  rationales?: Partial<Record<keyof Omit<TopicScores, "rationales">, string>>;
}

export interface TopicRow {
  id: number;
  title: string;
  summary: string;
  raw_item_ids_json: string;
  scores_json: string | null;
  total_score: number | null;
  status: TopicStatus;
  filter_passed: number | null;
  filter_reason: string | null;
  created_at: string;
  updated_at: string;
  /** news | edit | quiz — ось evergreen, default news */
  content_kind?: string;
}

export interface ScriptPhrase {
  text: string;
  start_sec: number;
  end_sec: number;
  note?: string; // графика / статкарточка / пауза
}

export interface ScriptJson {
  duration_sec: number;
  hook: string;
  phrases: ScriptPhrase[];
  cta: string;
  montage_notes: string[];
}

export interface ContentPackRow {
  id: number;
  topic_id: number;
  script_json: string;
  titles_json: string;
  description: string;
  tags_json: string;
  pinned_comment: string;
  social_post: string;
  copyright_warnings_json: string | null;
  model_used: string;
  created_at: string;
  content_kind?: string;
}

export interface VideoRow {
  id: number;
  youtube_video_id: string;
  topic_id: number | null;
  content_pack_id: number | null;
  title_used: string;
  published_at: string;
  platforms_json: string;
  created_at: string;
}

export interface MetricsRow {
  id: number;
  video_id: number;
  snapshot_at: string;
  snapshot_label: SnapshotLabel;
  views: number | null;
  retention_3s: number | null;
  avg_view_percentage: number | null;
  likes: number | null;
  comments: number | null;
  subscribers_gained: number | null;
  swipe_away: number | null;
  raw_json: string | null;
  created_at: string;
}

export interface InsightRow {
  id: number;
  period_start: string;
  period_end: string;
  body: string;
  weight_suggestions_json: string | null;
  bible_diff: string | null;
  applied_to_bible: number;
  model_used: string | null;
  created_at: string;
}

export interface JobRunRow {
  id: number;
  job_name: string;
  started_at: string;
  finished_at: string | null;
  status: "running" | "success" | "failed";
  error: string | null;
  meta_json: string | null;
}
