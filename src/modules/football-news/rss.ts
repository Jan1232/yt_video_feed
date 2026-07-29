import Parser from "rss-parser";
import { makeExternalId } from "../../utils/http.js";
import { sanitizeFeedText } from "../../utils/sanitize.js";

export interface ParsedRssItem {
  externalId: string;
  title: string;
  body: string | null;
  url: string | null;
  publishedAt: string | null;
  guid: string | null;
}

const parser = new Parser({
  timeout: 0, // таймаут снаружи через withRetries/withTimeout
  headers: {
    "User-Agent": "yt-bot/0.1 (+https://t.me/vnfutbol; football-news collector)",
    Accept: "application/rss+xml, application/xml, text/xml, */*",
  },
});

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function toIsoDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

export async function parseRssFeed(xml: string): Promise<ParsedRssItem[]> {
  const feed = await parser.parseString(xml);
  const out: ParsedRssItem[] = [];

  for (const item of feed.items ?? []) {
    const title = sanitizeFeedText(item.title?.trim() || "без заголовка", 500);
    const link = item.link?.trim() || item.guid?.trim() || null;
    const guid = (typeof item.guid === "string" ? item.guid : item.id)?.trim() || null;
    const rawBody = item.contentSnippet || item.content || item.summary || item.description || "";
    const body = rawBody ? sanitizeFeedText(stripHtml(String(rawBody)), 4000) : null;
    const publishedAt = toIsoDate(item.isoDate || item.pubDate);

    const externalId = guid
      ? makeExternalId(["guid", guid])
      : makeExternalId([link, title]);

    out.push({
      externalId,
      title,
      body,
      url: link,
      publishedAt,
      guid,
    });
  }

  return out;
}

export async function fetchRssXml(
  url: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchFn(url, {
    headers: {
      "User-Agent": "yt-bot/0.1 (+https://t.me/vnfutbol; football-news collector)",
      Accept: "application/rss+xml, application/xml, text/xml, */*",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return await res.text();
}
