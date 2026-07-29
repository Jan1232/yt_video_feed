/** Ортогональная ось к TOPIC_TYPES: news (реактив) vs evergreen-форматы. */

export const CONTENT_KINDS = ["news", "edit", "quiz"] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

export function isContentKind(v: unknown): v is ContentKind {
  return typeof v === "string" && (CONTENT_KINDS as readonly string[]).includes(v);
}

export function parseContentKind(v: unknown): ContentKind {
  return isContentKind(v) ? v : "news";
}
