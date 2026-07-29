/**
 * Официальные / новостные каналы YouTube → green/yellow/red для футажа.
 * Рамка та же, что у copyright пакета: безопаснее брать с зелёного.
 */

export type FootageRisk = "green" | "yellow" | "red";
export type FootageSourceKind = "official" | "news" | "fan" | "unknown";

export interface ChannelRisk {
  risk: FootageRisk;
  kind: FootageSourceKind;
  reason: string;
}

/** Известные channelId (UC…) — пополнять по мере калибровки. */
const OFFICIAL_CHANNEL_IDS = new Set<string>([
  // пополнять реальными UC… после первых прогонов
]);

const TITLE_OFFICIAL: Array<{ re: RegExp; label: string }> = [
  { re: /\bfifa\b/i, label: "FIFA" },
  { re: /\buefa\b/i, label: "UEFA" },
  { re: /premier\s*league/i, label: "Premier League" },
  { re: /\bla\s*liga\b/i, label: "La Liga" },
  { re: /serie\s*a\b/i, label: "Serie A" },
  { re: /bundesliga/i, label: "Bundesliga" },
  { re: /ligue\s*1\b/i, label: "Ligue 1" },
  { re: /\brpl\b|российск(ая|ой)\s+премьер/i, label: "RPL" },
  { re: /conmebol/i, label: "CONMEBOL" },
  { re: /afc\s+asian/i, label: "AFC" },
  { re: /manchester\s+united\s+official|manutd/i, label: "Man Utd Official" },
  { re: /manchester\s+city\b/i, label: "Man City" },
  { re: /\bliverpool\s+fc\b/i, label: "Liverpool FC" },
  { re: /\bchelsea\s+fc\b/i, label: "Chelsea FC" },
  { re: /\barsenal\b.*official|arsenal\s+fc/i, label: "Arsenal" },
  { re: /real\s+madrid/i, label: "Real Madrid" },
  { re: /fc\s+barcelona|barça|barca/i, label: "Barcelona" },
  { re: /bayern\s+m[uü]nchen|fc\s+bayern/i, label: "Bayern" },
  { re: /\bpsg\b|paris\s+saint/i, label: "PSG" },
  { re: /галатасарай|galatasaray/i, label: "Galatasaray" },
  { re: /спартак\s+москва|spartak\s+moscow/i, label: "Spartak" },
  { re: /\bзенит\b|fc\s+zenit/i, label: "Zenit" },
  { re: /цска|cska/i, label: "CSKA" },
  { re: /краснодар|fc\s+krasnodar/i, label: "Krasnodar" },
  { re: /наполи|ssc\s+napoli/i, label: "Napoli" },
  { re: /tottenham|spurs/i, label: "Tottenham" },
  { re: /official\s+(club|channel|youtube)/i, label: "Official channel" },
];

const TITLE_NEWS: Array<{ re: RegExp; label: string }> = [
  { re: /\bespn\b/i, label: "ESPN" },
  { re: /sky\s*sports/i, label: "Sky Sports" },
  { re: /\bbbc\b/i, label: "BBC" },
  { re: /the\s+athletic/i, label: "The Athletic" },
  { re: /матч\s*тв|match\s*tv/i, label: "Матч ТВ" },
  { re: /sports\.ru|спортс\.ру/i, label: "Sports.ru" },
  { re: /championat|чемпионат/i, label: "Championat" },
  { re: /\bcnn\b/i, label: "CNN" },
  { re: /cbs\s*sports/i, label: "CBS Sports" },
  { re: /goal\.com|\bgoal\b/i, label: "Goal" },
  { re: /transfermarkt/i, label: "Transfermarkt" },
  { re: /beinsports|bein\s*sports/i, label: "beIN" },
  { re: /dazn/i, label: "DAZN" },
  { re: /tnt\s*sports/i, label: "TNT Sports" },
];

/** Типичный фан/хайлайт-спам — серее. */
const FAN_HINT =
  /\b(fan|fans|edit|edits|best\s+moments|all\s+goals|full\s+match|watch\s+along|reaction|react)\b|нарезк|все\s+голы|полный\s+матч|фан[-\s]?клуб/i;

export function classifyChannel(
  channelTitle: string | null | undefined,
  channelId?: string | null,
  videoTitle?: string | null,
): ChannelRisk {
  const title = (channelTitle ?? "").trim();
  const vidTitle = (videoTitle ?? "").trim();

  if (channelId && OFFICIAL_CHANNEL_IDS.has(channelId)) {
    return { risk: "green", kind: "official", reason: "известный официальный channelId" };
  }

  for (const { re, label } of TITLE_OFFICIAL) {
    if (re.test(title)) {
      return { risk: "green", kind: "official", reason: `официальный/лига/клуб: ${label}` };
    }
  }

  for (const { re, label } of TITLE_NEWS) {
    if (re.test(title)) {
      return { risk: "yellow", kind: "news", reason: `новостной: ${label}` };
    }
  }

  if (FAN_HINT.test(title) || FAN_HINT.test(vidTitle)) {
    return { risk: "red", kind: "fan", reason: "фан/нарезка/хайлайт-стиль" };
  }

  if (/highlights?|хайлайт/i.test(vidTitle) && !/press|conference|interview|интервью|пресс/i.test(vidTitle)) {
    return { risk: "red", kind: "fan", reason: "хайлайт без официального канала" };
  }

  return { risk: "yellow", kind: "unknown", reason: "канал не в allowlist — смотреть вручную" };
}

export function riskEmoji(risk: FootageRisk): string {
  if (risk === "green") return "🟢";
  if (risk === "yellow") return "🟡";
  return "🔴";
}
