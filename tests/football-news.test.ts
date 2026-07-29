import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, closeDb, migrate } from "../src/db/index.js";
import { loadConfig } from "../src/config.js";
import {
  runFootballNews,
  embedText,
  buildEmbedInput,
  parseRssFeed,
  pickClusterAmong,
} from "../src/modules/football-news/index.js";
import { cosineSimilarity } from "../src/utils/http.js";

const FIXTURE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Test Feed</title>
    <item>
      <title>Холанд забил 14 голов за 11 матчей</title>
      <link>https://example.com/news/haaland-14</link>
      <guid>guid-haaland-14</guid>
      <pubDate>Mon, 01 Jan 2024 12:00:00 GMT</pubDate>
      <description>Норвежец снова в огне. Манчестер Сити лидирует.</description>
    </item>
    <item>
      <title>Арсенал теряет очки на выезде</title>
      <link>https://example.com/news/arsenal-draw</link>
      <guid>guid-arsenal-draw</guid>
      <pubDate>Mon, 01 Jan 2024 13:00:00 GMT</pubDate>
      <description>Канониры сыграли вничью с середняком.</description>
    </item>
  </channel>
</rss>`;

const FIXTURE_RSS_NEAR_DUP = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Other Feed</title>
    <item>
      <title>Холанд забил 14 голов за 11 матчей в АПЛ</title>
      <link>https://other.com/haaland</link>
      <guid>other-haaland-14</guid>
      <pubDate>Mon, 01 Jan 2024 12:30:00 GMT</pubDate>
      <description>Норвежец снова в огне. Манчестер Сити лидирует в таблице.</description>
    </item>
  </channel>
</rss>`;

function mockFetch(routes: Record<string, { status?: number; body?: string; fail?: boolean }>) {
  return async (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    const route = Object.entries(routes).find(([k]) => url.includes(k) || url === k);
    if (!route) {
      return new Response("not found", { status: 404 });
    }
    const [, cfg] = route;
    if (cfg.fail) {
      throw new Error(`network down: ${url}`);
    }
    return new Response(cfg.body ?? "", {
      status: cfg.status ?? 200,
      headers: { "Content-Type": "application/rss+xml" },
    });
  };
}

describe("embed + cluster", () => {
  it("похожие заголовки дают высокий cosine", () => {
    const a = embedText(
      buildEmbedInput(
        "Холанд забил 14 голов за 11 матчей",
        "Норвежец снова в огне. Манчестер Сити лидирует.",
        500,
      ),
    );
    const b = embedText(
      buildEmbedInput(
        "Холанд забил 14 голов за 11 матчей в АПЛ",
        "Норвежец снова в огне. Манчестер Сити лидирует в таблице.",
        500,
      ),
    );
    const score = cosineSimilarity(a, b);
    expect(score).toBeGreaterThanOrEqual(0.82);
  });

  it("разные темы далеки", () => {
    const a = embedText("Холанд забил 14 голов за 11 матчей");
    const b = embedText("Сборная Бразилии объявила состав на товарищеский матч");
    expect(cosineSimilarity(a, b)).toBeLessThan(0.82);
  });

  it("pickClusterAmong объединяет близкие", () => {
    const a = embedText("Холанд забил 14 голов за 11 матчей. Норвежец снова в огне.");
    const b = embedText("Холанд забил 14 голов за 11 матчей в АПЛ. Норвежец снова в огне.");
    const match = pickClusterAmong(b, [{ id: 1, clusterId: 1, embedding: a }], 0.82);
    expect(match).not.toBeNull();
    expect(match!.clusterId).toBe(1);
  });

  it("склеивает дубли Камп Ноу с разным wording (hybrid)", async () => {
    const { isNearDuplicate, titleJaccardScore } = await import(
      "../src/modules/football-news/cluster.js"
    );
    const t1 =
      "54-летний рабочий погиб на «Камп Ноу» в результате несчастного случая при работах по реконструкции";
    const b1 = "На «Камп Ноу» погиб рабочий в ходе работ по реконструкции.";
    const t2 =
      "На домашнем стадионе «Барселоны» «Камп Ноу» во время реконструкции погиб рабочий — AS";
    const b2 =
      "На стадионе «Камп Ноу», домашней арене «Барселоны», во время реконструкции погиб рабочий.";
    const cos = cosineSimilarity(
      embedText(buildEmbedInput(t1, b1, 500)),
      embedText(buildEmbedInput(t2, b2, 500)),
    );
    const jac = titleJaccardScore(t1, b1, t2, b2);
    expect(isNearDuplicate(cos, jac)).toBe(true);
  });
});

describe("parseRssFeed", () => {
  it("парсит guid и контент", async () => {
    const items = await parseRssFeed(FIXTURE_RSS);
    expect(items).toHaveLength(2);
    expect(items[0]!.guid).toBe("guid-haaland-14");
    expect(items[0]!.title).toContain("Холанд");
    expect(items[0]!.externalId).toBeTruthy();
  });

  it("без guid — хеш url+title", async () => {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel>
      <item><title>Тест</title><link>https://x.com/1</link></item>
    </channel></rss>`;
    const items = await parseRssFeed(xml);
    expect(items[0]!.externalId).toHaveLength(32);
  });
});

describe("runFootballNews", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "yt-bot-news-"));
    dbPath = join(dir, "test.db");
    process.env.NODE_ENV = "test";
    openDb(dbPath);
    migrate(dbPath);
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  function testConfig() {
    const cfg = loadConfig(true);
    cfg.football_news.max_retries = 1;
    cfg.football_news.retry_base_ms = 10;
    cfg.football_news.request_timeout_ms = 2000;
    cfg.football_news.sources.rss = [
      {
        id: "feed_a",
        name: "Feed A",
        url: "https://feeds.test/a.xml",
        enabled: true,
      },
      {
        id: "feed_b",
        name: "Feed B",
        url: "https://feeds.test/b.xml",
        enabled: true,
      },
      {
        id: "feed_down",
        name: "Feed Down",
        url: "https://feeds.test/down.xml",
        enabled: true,
      },
    ];
    return cfg;
  }

  it("идемпотентность: повторный прогон = 0 новых строк", async () => {
    const cfg = testConfig();
    const fetchFn = mockFetch({
      "a.xml": { body: FIXTURE_RSS },
      "b.xml": { body: FIXTURE_RSS_NEAR_DUP },
      "down.xml": { body: FIXTURE_RSS },
    });

    const db = openDb(dbPath);
    const first = await runFootballNews({ config: cfg, db, fetchFn });
    expect(first.inserted).toBeGreaterThan(0);

    const count1 = (db.prepare(`SELECT COUNT(*) AS c FROM raw_items`).get() as { c: number }).c;

    const second = await runFootballNews({ config: cfg, db, fetchFn });
    expect(second.inserted).toBe(0);
    expect(second.skipped_dup).toBe(count1);

    const count2 = (db.prepare(`SELECT COUNT(*) AS c FROM raw_items`).get() as { c: number }).c;
    expect(count2).toBe(count1);
  });

  it("дедуп: близкие тексты из разных фидов → один кластер", async () => {
    const cfg = testConfig();
    cfg.football_news.sources.rss = cfg.football_news.sources.rss.filter(
      (s) => s.id !== "feed_down",
    );
    const fetchFn = mockFetch({
      "a.xml": { body: FIXTURE_RSS },
      "b.xml": { body: FIXTURE_RSS_NEAR_DUP },
    });

    const db = openDb(dbPath);
    const result = await runFootballNews({ config: cfg, db, fetchFn });
    expect(result.clusters_joined).toBeGreaterThanOrEqual(1);

    const haaland = db
      .prepare(
        `SELECT cluster_id FROM raw_items WHERE title LIKE '%Холанд%' ORDER BY id`,
      )
      .all() as { cluster_id: number }[];
    expect(haaland.length).toBe(2);
    expect(haaland[0]!.cluster_id).toBe(haaland[1]!.cluster_id);
  });

  it("недоступный фид не роняет прогон", async () => {
    const cfg = testConfig();
    // 1 retry + fail → быстро
    cfg.football_news.max_retries = 0;
    const fetchFn = mockFetch({
      "a.xml": { body: FIXTURE_RSS },
      "b.xml": { body: FIXTURE_RSS_NEAR_DUP },
      "down.xml": { fail: true },
    });

    const db = openDb(dbPath);
    const result = await runFootballNews({ config: cfg, db, fetchFn });

    expect(result.sources.some((s) => s.source_key === "feed_down" && !s.ok)).toBe(true);
    expect(result.sources.filter((s) => s.ok).length).toBe(2);
    expect(result.inserted).toBeGreaterThan(0);

    const down = db
      .prepare(`SELECT last_error, active FROM sources WHERE source_key = 'feed_down'`)
      .get() as { last_error: string; active: number };
    expect(down.last_error).toBeTruthy();
  });

  it("dry-run не пишет raw_items", async () => {
    const cfg = testConfig();
    cfg.football_news.sources.rss = cfg.football_news.sources.rss.filter(
      (s) => s.id === "feed_a",
    );
    const fetchFn = mockFetch({ "a.xml": { body: FIXTURE_RSS } });
    const db = openDb(dbPath);

    const result = await runFootballNews({ config: cfg, db, fetchFn, dryRun: true });
    expect(result.dry_run).toBe(true);
    expect(result.inserted).toBe(2);

    const count = (db.prepare(`SELECT COUNT(*) AS c FROM raw_items`).get() as { c: number }).c;
    expect(count).toBe(0);
  });
});
