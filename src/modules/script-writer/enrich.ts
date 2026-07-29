import type Database from "better-sqlite3";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { getEnv, type AppConfig } from "../../config.js";
import type { TopicRow } from "../../db/types.js";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import { wrapAsData } from "../../utils/sanitize.js";
import { contentTokens } from "../football-news/embed.js";

export interface SourceDoc {
  id?: number;
  title: string;
  body: string;
  url: string | null;
  origin: "raw_item" | "related" | "article_fetch";
}

export interface ResearchBrief {
  angle: string;
  facts_from_sources: string[];
  context_general_knowledge: string[];
  open_questions: string[];
  must_avoid_repetition: string[];
  enrichment_notes: string;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchArticleText(url: string, maxChars = 3500): Promise<string | null> {
  const log = getLogger("script-enrich");
  try {
    const env = getEnv();
    const proxyUrl = env.openclawProxyUrl || env.httpProxy || "http://127.0.0.1:10809";
    const dispatcher = new ProxyAgent(proxyUrl);
    const res = await undiciFetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "yt-bot/0.1 (+internal research)",
        Accept: "text/html,application/xhtml+xml",
      },
      dispatcher,
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      log.warn({ url, status: res.status }, "article fetch failed");
      return null;
    }
    const html = await res.text();
    const text = stripHtml(html);
    if (text.length < 120) return null;
    return text.slice(0, maxChars);
  } catch (err) {
    log.warn({ err, url }, "article fetch error");
    return null;
  }
}

function loadPrimaryDocs(db: Database.Database, topic: TopicRow): SourceDoc[] {
  let ids: number[] = [];
  try {
    ids = JSON.parse(topic.raw_item_ids_json) as number[];
  } catch {
    ids = [];
  }
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT id, title, body, url FROM raw_items WHERE id IN (${placeholders})`,
    )
    .all(...ids) as Array<{
    id: number;
    title: string;
    body: string | null;
    url: string | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    body: (r.body ?? "").slice(0, 2000),
    url: r.url,
    origin: "raw_item" as const,
  }));
}

/** Похожие новости из БД по пересечению токенов заголовка. */
function findRelatedDocs(
  db: Database.Database,
  topic: TopicRow,
  primaryIds: number[],
  limit = 5,
): SourceDoc[] {
  const tokens = [...contentTokens(topic.title, topic.summary)].filter(
    (t) => !t.includes("_") && t.length >= 4,
  );
  if (tokens.length === 0) return [];
  const keyTokens = tokens.slice(0, 8);
  const likes = keyTokens.map(() => `title LIKE ? OR body LIKE ?`).join(" OR ");
  const params: string[] = [];
  for (const t of keyTokens) {
    params.push(`%${t}%`, `%${t}%`);
  }
  const exclude =
    primaryIds.length > 0
      ? `AND id NOT IN (${primaryIds.map(() => "?").join(",")})`
      : "";
  const rows = db
    .prepare(
      `SELECT id, title, body, url FROM raw_items
       WHERE (${likes})
         ${exclude}
         AND COALESCE(published_at, fetched_at) >= datetime('now', '-14 days')
       ORDER BY COALESCE(published_at, fetched_at) DESC
       LIMIT 40`,
    )
    .all(...params, ...primaryIds) as Array<{
    id: number;
    title: string;
    body: string | null;
    url: string | null;
  }>;

  const scored = rows
    .map((r) => {
      const rt = contentTokens(r.title, r.body);
      let hit = 0;
      for (const t of keyTokens) if (rt.has(t)) hit++;
      return { r, hit };
    })
    .filter((x) => x.hit >= 2)
    .sort((a, b) => b.hit - a.hit)
    .slice(0, limit);

  return scored.map(({ r }) => ({
    id: r.id,
    title: r.title,
    body: (r.body ?? "").slice(0, 1200),
    url: r.url,
    origin: "related" as const,
  }));
}

export async function gatherSourceDocs(
  db: Database.Database,
  topic: TopicRow,
): Promise<SourceDoc[]> {
  const primary = loadPrimaryDocs(db, topic);
  const primaryIds = primary.map((p) => p.id!).filter(Boolean);
  const related = findRelatedDocs(db, topic, primaryIds, 5);
  const docs = [...primary, ...related];

  // Догружаем полный текст 1–2 URL (источник часто обрезан в RSS)
  const urls = [...new Set(docs.map((d) => d.url).filter(Boolean))] as string[];
  for (const url of urls.slice(0, 2)) {
    const text = await fetchArticleText(url);
    if (!text) continue;
    docs.push({
      title: `FULL_ARTICLE ${url}`,
      body: text,
      url,
      origin: "article_fetch",
    });
  }
  return docs;
}

/**
 * Research-pass: что добавить в сценарий, чтобы не было самоповторов.
 */
export async function buildResearchBrief(opts: {
  config: AppConfig;
  topic: TopicRow;
  docs: SourceDoc[];
  ownerRevision?: string;
  lessons?: string;
}): Promise<ResearchBrief> {
  const log = getLogger("script-enrich");
  const payload = {
    topic_id: opts.topic.id,
    title: opts.topic.title,
    summary: opts.topic.summary,
    owner_revision: opts.ownerRevision ?? null,
    sources: opts.docs.map((d) => ({
      origin: d.origin,
      title: d.title,
      url: d.url,
      body: d.body.slice(0, 1800),
    })),
  };

  const system = [
    "Ты исследователь для YouTube Shorts «ВСЕ НА ФУТБОЛ».",
    "Задача: подготовить бриф для сценариста, чтобы ролик был плотным по фактам, без самоповторов.",
    "Верни ТОЛЬКО JSON:",
    JSON.stringify({
      angle: "главный угол ролика одной фразой",
      facts_from_sources: ["только то, что есть в источниках"],
      context_general_knowledge: [
        "общеизвестный контекст (напр. MAGA = слоган Трампа), помечай как фон, не как новость",
      ],
      open_questions: ["чего не хватает в источниках — не выдумывать ответ"],
      must_avoid_repetition: ["какой факт нельзя повторять двумя фразами подряд"],
      enrichment_notes: "как развернуть 30–45с: контекст, причина, реакция, аналог, вопрос зрителю",
    }),
    "Запрещено придумывать травмы/конфликты/причины, если их нет в sources.",
    "Если причины нет в источниках — положи в open_questions и предложи честную формулировку «пока не назвали причину».",
    "Общеизвестный фон (слоганы, имена турниров) — в context_general_knowledge.",
  ].join("\n");

  try {
    const res = await chatCompletion({
      module: "script-research",
      model: opts.config.llm.filter_model,
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            opts.lessons ? `OWNER FEEDBACK:\n${opts.lessons.slice(0, 1500)}` : "",
            wrapAsData("research_input", JSON.stringify(payload, null, 2)),
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
      ],
      maxTokens: 1200,
      temperature: 0.2,
    });
    const brief = extractJson<ResearchBrief>(res.content);
    log.info(
      {
        topicId: opts.topic.id,
        facts: brief.facts_from_sources?.length ?? 0,
        gk: brief.context_general_knowledge?.length ?? 0,
      },
      "research brief ready",
    );
    return brief;
  } catch (err) {
    log.warn({ err, topicId: opts.topic.id }, "research brief failed, using stub");
    return {
      angle: opts.topic.title,
      facts_from_sources: [opts.topic.summary],
      context_general_knowledge: [],
      open_questions: ["Недостаточно данных в RSS — проверить статью вручную"],
      must_avoid_repetition: ["Не пересказывать заголовок разными словами"],
      enrichment_notes: opts.ownerRevision ?? "Добавить контекст и следствие, без воды",
    };
  }
}
