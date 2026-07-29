/**
 * Релевантность к ЭТОЙ теме: нужен герой и/или суть события.
 * Клуб из биографии + чужой fight-ролик — отсев.
 */

export interface RelevanceContext {
  mainEvent: string;
  topicTitle?: string;
  heroNames: string[];
  speakerNames: string[];
  teams?: string[];
  topicType?: string;
  scriptHint?: string;
}

const STOP = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "video",
  "official",
  "youtube",
  "watch",
  "или",
  "это",
  "этот",
  "эта",
  "после",
  "перед",
  "когда",
  "чтобы",
  "также",
  "очень",
  "года",
  "лет",
  "football",
  "soccer",
  "матч",
  "клуба",
  "клуб",
  "real", // слишком широко без madrid+героя
]);

const HERO_LATIN: Array<[RegExp, string]> = [
  [/зидан/i, "zidane"],
  [/дешам/i, "deschamps"],
  [/винисиус|vinicius|vin[ií]cius|\bvini\b/i, "vinicius"],
  [/кукурель/i, "cucurella"],
  [/осимхен/i, "osimhen"],
  [/демонс/i, "demontse"],
  [/кейн/i, "kane"],
  [/месси/i, "messi"],
  [/инфантино/i, "infantino"],
];

/** Без диакритики: Vinícius → vinicius */
function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

function heroAnchors(names: string[]): string[] {
  const out: string[] = [];
  for (const n of names) {
    const parts = n.trim().split(/\s+/).filter(Boolean);
    for (const p of parts) {
      if (p.length >= 4) out.push(fold(p));
    }
    // латиница из кириллического имени (Винисиус → Vinicius Junior)
    const lat = n
      .replace(/винисиус(?:\s+жуниор)?/gi, "vinicius")
      .replace(/зидан/gi, "zidane")
      .replace(/кукурель[яиеью]?/gi, "cucurella");
    if (lat !== n) {
      for (const p of lat.split(/\s+/)) {
        if (p.length >= 4) out.push(fold(p));
      }
    }
    for (const [re, latName] of HERO_LATIN) {
      if (re.test(n)) out.push(latName);
    }
  }
  return [...new Set(out)];
}

function heroAnchorsFromTopic(ctx: RelevanceContext): string[] {
  const fromNames = heroAnchors([...ctx.heroNames, ...ctx.speakerNames]);
  const blob = `${ctx.mainEvent} ${ctx.topicTitle ?? ""}`;
  const extra: string[] = [];
  for (const [re, lat] of HERO_LATIN) {
    if (re.test(blob)) extra.push(lat);
  }
  // латинские имена уже в тексте
  if (/zidane/i.test(blob)) extra.push("zidane");
  if (/deschamps/i.test(blob)) extra.push("deschamps");
  if (/vinicius|винисиус/i.test(blob)) extra.push("vinicius");
  return [...new Set([...fromNames, ...extra])];
}

/** Смысловые токены события (без клубов-шума). */
function eventTokens(ctx: RelevanceContext): string[] {
  const blob = fold(`${ctx.mainEvent} ${ctx.topicTitle ?? ""}`);
  const toks = blob
    .split(/[^a-zA-Zа-яё0-9]+/i)
    .map((t) => t.trim())
    .filter((t) => t.length >= 4 && !STOP.has(t));

  const mapped: string[] = [];
  for (const t of toks) {
    mapped.push(t);
    if (/франц/i.test(t)) mapped.push("france", "french");
    if (/тренер|возглав|назнач/i.test(t)) mapped.push("coach", "manager", "appointed");
    if (/дешам/i.test(t)) mapped.push("deschamps");
    if (/зидан/i.test(t)) mapped.push("zidane");
    if (/винисиус/i.test(t)) mapped.push("vinicius");
    if (/продав|отказ|оста[её]т/i.test(t)) mapped.push("sell", "sale", "stay", "transfer");
  }
  for (const t of ctx.teams ?? []) {
    for (const p of fold(t).split(/\s+/)) {
      if (p.length >= 3 && p !== "real") mapped.push(p);
    }
  }
  return [...new Set([...mapped, ...heroAnchorsFromTopic(ctx)])];
}

const HARD_NOISE =
  /\b(sales\s+interview|project\s+manager|citizenship|n-400|musical|where\s+are\s+they\s+now|huberman|minute\s+clinic|pink\s+concussions|full\s+match\s+simulation|refcam\s+pov)\b/i;

/** Чужой инцидент / компиляции драк — если тема не про это. */
const INCIDENT_WORDS =
  /\b(brawls?|fights?|fighting|melee|mass\s+brawl|драка|сотрясен|concussion|referee\s+falling|heated\s+moments?|brutal\s+fouls?|fouls?\s*&|fights?\s*,\s*fouls|vs\.?\s+barcelona.{0,40}fight)\b/i;

export function relevanceScore(
  title: string,
  channelTitle: string,
  ctx: RelevanceContext,
): { score: number; ok: boolean; reason?: string } {
  const blob = fold(`${title} ${channelTitle}`);
  const topicBlob = fold(
    `${ctx.mainEvent} ${ctx.topicTitle ?? ""} ${ctx.scriptHint ?? ""}`,
  );

  if (HARD_NOISE.test(blob)) {
    return { score: -100, ok: false, reason: "noise" };
  }

  if (INCIDENT_WORDS.test(blob) && !INCIDENT_WORDS.test(topicBlob)) {
    return { score: -90, ok: false, reason: "чужой сюжет (fight/fouls не в теме)" };
  }

  const heroes = heroAnchorsFromTopic(ctx);
  const heroHit = heroes.some((h) => h.length >= 4 && blob.includes(fold(h)));

  const tokens = eventTokens(ctx);
  const matched = tokens.filter((t) => t.length >= 3 && blob.includes(fold(t)));

  const teamHit = (ctx.teams ?? []).some((t) => {
    const parts = fold(t)
      .split(/\s+/)
      .filter((p) => p.length >= 3 && p !== "real");
    return parts.some((p) => blob.includes(p));
  });

  // Без героя — только если сильно пересекается с сутью события (не один клуб)
  if (!heroHit) {
    const nonTeamMatched = matched.filter((t) => {
      const teamsLower = (ctx.teams ?? []).map((x) => x.toLowerCase());
      return !teamsLower.some((tm) => tm.includes(t) || t.includes(tm.split(/\s+/)[0]!));
    });
    if (nonTeamMatched.length < 2) {
      return {
        score: -40,
        ok: false,
        reason: "нет героя и слабое пересечение с событием",
      };
    }
  }

  // Только клуб / Real без героя и без coach/france — мусор
  if (!heroHit && teamHit && matched.length <= 2) {
    return { score: -30, ok: false, reason: "только клуб, без героя/сути" };
  }

  let score = matched.length * 10;
  if (heroHit) score += 55;
  if (teamHit) score += 12;
  // буст за coach/manager/france рядом с героем
  if (heroHit && /\b(coach|manager|appointed|france|french|тренер|сборн)\b/i.test(blob)) {
    score += 20;
  }
  // пенальти: голы/хайлайты клуба без связи с назначением, если тема про тренера сборной
  if (
    /coach|manager|тренер|возглав|сборн|france/i.test(topicBlob) &&
    /\b(best\s+goals?|all\s+\d+\s+goals|highlights?|el\s+clasico)\b/i.test(blob) &&
    !/\b(coach|manager|france|french|deschamps|appointed)\b/i.test(blob)
  ) {
    score -= 25;
  }

  return {
    score,
    ok: score >= 40 || (heroHit && score >= 50),
    reason: matched.slice(0, 6).join(",") || (heroHit ? "hero" : ""),
  };
}
