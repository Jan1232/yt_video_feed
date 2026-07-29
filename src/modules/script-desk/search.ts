import { ProxyAgent, fetch as undiciFetch } from "undici";
import { getEnv } from "../../config.js";
import { getLogger } from "../../logger.js";

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface FetchedPage {
  url: string;
  title: string;
  text: string;
}

function dispatcher() {
  const env = getEnv();
  const proxyUrl = env.openclawProxyUrl || env.httpProxy || "http://127.0.0.1:10809";
  return new ProxyAgent(proxyUrl);
}

function decodeHtml(s: string): string {
  return s
    .replace(/&#x27;/gi, "'")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#x2F;/gi, "/");
}

function stripHtml(html: string): string {
  return decodeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  );
}

/** DuckDuckGo HTML (бесплатно, без ключа) через xray-прокси. */
export async function duckDuckGoSearch(
  query: string,
  limit = 6,
): Promise<SearchHit[]> {
  const log = getLogger("desk-search");
  const url =
    "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
  try {
    const res = await undiciFetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        Accept: "text/html",
      },
      dispatcher: dispatcher(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      log.warn({ query, status: res.status }, "ddg search http fail");
      return [];
    }
    const html = await res.text();
    const hits: SearchHit[] = [];
    const re =
      /class="result__a"[^>]*href="[^"]*uddg=([^&"]+)[^"]*"[^>]*>([\s\S]*?)<\/a>[\s\S]*?class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|td)/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && hits.length < limit) {
      const rawUrl = decodeURIComponent(m[1] ?? "");
      const title = stripHtml(m[2] ?? "");
      const snippet = stripHtml(m[3] ?? "");
      if (!rawUrl.startsWith("http")) continue;
      if (/duckduckgo\.com/i.test(rawUrl)) continue;
      hits.push({ title, url: rawUrl, snippet });
    }
    // fallback simpler parse
    if (hits.length === 0) {
      const re2 = /uddg=(https?%3A%2F%2F[^&"]+)/gi;
      const seen = new Set<string>();
      while ((m = re2.exec(html)) !== null && hits.length < limit) {
        const u = decodeURIComponent(m[1] ?? "");
        if (seen.has(u) || /duckduckgo/i.test(u)) continue;
        seen.add(u);
        hits.push({ title: u, url: u, snippet: "" });
      }
    }
    log.info({ query, hits: hits.length }, "ddg search ok");
    return hits;
  } catch (err) {
    log.warn({ err, query }, "ddg search error");
    return [];
  }
}

/** Google News RSS — бесплатный fallback, когда DDG пустой/режет. */
export async function googleNewsSearch(
  query: string,
  limit = 6,
): Promise<SearchHit[]> {
  const log = getLogger("desk-search");
  const url =
    "https://news.google.com/rss/search?q=" +
    encodeURIComponent(query) +
    "&hl=ru&gl=RU&ceid=RU:ru";
  try {
    const res = await undiciFetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        Accept: "application/rss+xml, application/xml, text/xml, */*",
      },
      dispatcher: dispatcher(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      log.warn({ query, status: res.status }, "gnews search http fail");
      return [];
    }
    const xml = await res.text();
    const hits: SearchHit[] = [];
    const itemRe = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;
    while ((m = itemRe.exec(xml)) !== null && hits.length < limit) {
      const block = m[1] ?? "";
      const title = stripHtml((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, ""));
      const link = (block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1] ?? "").trim();
      const desc = stripHtml((block.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1] ?? "").replace(/<!\[CDATA\[|\]\]>/g, ""));
      if (!link.startsWith("http")) continue;
      hits.push({ title: title || link, url: link, snippet: desc.slice(0, 400) });
    }
    log.info({ query, hits: hits.length }, "gnews search ok");
    return hits;
  } catch (err) {
    log.warn({ err, query }, "gnews search error");
    return [];
  }
}

async function searchQuery(query: string, limit: number): Promise<SearchHit[]> {
  // Параллельно DDG + Google News; короткие фразы лучше цепляют оба.
  const [ddg, gnews] = await Promise.all([
    duckDuckGoSearch(query, limit),
    googleNewsSearch(query, limit),
  ]);
  const out: SearchHit[] = [];
  const seen = new Set<string>();
  for (const h of [...ddg, ...gnews]) {
    if (seen.has(h.url)) continue;
    seen.add(h.url);
    out.push(h);
    if (out.length >= limit * 2) break;
  }
  return out;
}

function extractMainContent(html: string, maxChars: number): string {
  // Грубый Readability: блоки с высокой долей текста vs тегов
  const chunks = html.split(/<\/?(?:p|div|article|section|li)[^>]*>/i);
  const scored: Array<{ text: string; score: number }> = [];
  for (const raw of chunks) {
    const tags = (raw.match(/<[^>]+>/g) ?? []).length;
    const text = stripHtml(raw);
    if (text.length < 80) continue;
    // штраф за навигацию/футер
    const lower = text.toLowerCase();
    if (/cookie|подписк|все права|меню|навигац|share|twitter|facebook/.test(lower) && text.length < 400)
      continue;
    const score = text.length / (1 + tags * 15);
    scored.push({ text, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 12).map((s) => s.text);
  const joined = (top.length ? top.join("\n\n") : stripHtml(html)).trim();
  return joined.slice(0, maxChars);
}

export async function fetchPageText(
  url: string,
  maxChars = 8000,
): Promise<FetchedPage | null> {
  const log = getLogger("desk-search");
  try {
    const res = await undiciFetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
      dispatcher: dispatcher(),
      signal: AbortSignal.timeout(12_000),
      redirect: "follow",
    });
    if (!res.ok) return null;
    const finalUrl = (res.url && String(res.url)) || url;
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? stripHtml(titleMatch[1] ?? "") : finalUrl;
    const text = extractMainContent(html, maxChars);
    if (text.length < 200) return null;
    return { url: finalUrl, title: title.slice(0, 200), text };
  } catch (err) {
    log.warn({ err, url }, "fetch page fail");
    return null;
  }
}

export async function searchAndFetch(opts: {
  queries: string[];
  maxHitsPerQuery?: number;
  maxPages?: number;
  deadlineMs: number;
  seedUrls?: string[];
}): Promise<{ hits: SearchHit[]; pages: FetchedPage[] }> {
  const log = getLogger("desk-search");
  const started = Date.now();
  const left = () => opts.deadlineMs - (Date.now() - started);
  const hits: SearchHit[] = [];
  const seenUrl = new Set<string>();

  for (const q of opts.queries) {
    if (left() < 20_000) break;
    const batch = await searchQuery(q, opts.maxHitsPerQuery ?? 5);
    for (const h of batch) {
      if (seenUrl.has(h.url)) continue;
      seenUrl.add(h.url);
      hits.push(h);
    }
    // антибан DDG
    await new Promise((r) => setTimeout(r, 450));
  }

  const pages: FetchedPage[] = [];
  const queue = [
    ...(opts.seedUrls ?? []).map((u) => ({ url: u, title: u, snippet: "" })),
    ...hits,
  ];
  const maxPages = opts.maxPages ?? 8;

  for (const item of queue) {
    if (pages.length >= maxPages) break;
    if (left() < 15_000) break;
    if (pages.some((p) => p.url === item.url)) continue;
    const page = await fetchPageText(item.url);
    if (page) {
      pages.push(page);
      continue;
    }
    // Google News / paywall: берём title+snippet как мини-страницу
    const snip = (item.snippet ?? "").trim();
    if (snip.length >= 80) {
      pages.push({
        url: item.url,
        title: item.title.slice(0, 200),
        text: `${item.title}\n\n${snip}`.slice(0, 5000),
      });
    }
  }

  log.info(
    { queries: opts.queries.length, hits: hits.length, pages: pages.length, ms: Date.now() - started },
    "searchAndFetch done",
  );
  return { hits, pages };
}
