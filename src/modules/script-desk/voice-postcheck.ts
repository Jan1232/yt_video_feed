import { embedNgram, embedSemantic } from "../embed/semantic.js";
import { cosineSimilarity } from "../../utils/http.js";

/** Канцелярит / газетный тон — совпадение = фейл. */
export const BUREAUCRACY_STOP =
  /по\s+мнению|по\s+версии|выносит\s+(жёсткий\s+)?приговор|данное\s+|является\s+|осуществляет|следует\s+отметить|последствие\s+прямое|стоит\s+подчеркнуть|утратил\s+шансы\s+на\s+награду|результативного\s+сезона\s+уже\s+недостаточно|по\s+факту\s+\S+\s+разделяет/gi;

/** Анонсные штампы телесуфлёра (арьергард; главное — few-shot). */
export const ANNOUNCER_CLICHE =
  /фраза,?\s+которая\s+разгоняет|свою\s+ценность\s+(он|она)?\s*подкрепляет|а\s+дальше\s+[—–-]|\bне\s+стал\s+решать\s+всё\s+тихо|что\s+важно\s+(отметить|понять)/gi;

/** Мелкие СМИ — нельзя в озвучке. */
export const SMALL_MEDIA_STOP =
  /чемпионат\.?ru|спорт\s*mail|советский\s+спорт|sport\.ru|bombardir|vietnam\.vn|sport5|championat\.com/gi;

const CUT_MARKERS =
  /\b(нарезк[ауие]|хайлайт|highlight|момент\s+гола|повтор\s+гола|gol\s+replay|трансляци[яи])/i;

/** CTA не участвует в pairwise block_repeat — по определению не повтор мысли. */
const CTA_LIKE =
  /залетайте|в\s+телег|ваш\s+вердикт|в\s+комментари|оставляйте\s+в\s+комментари|подписывайтесь|ссылка\s+в\s+описании/i;

function isCtaPhrase(text: string, cta?: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (cta && t.toLowerCase() === cta.trim().toLowerCase()) return true;
  if (cta && cta.trim().length >= 12 && t.toLowerCase().includes(cta.trim().toLowerCase().slice(0, 24))) {
    return true;
  }
  return CTA_LIKE.test(t);
}

/**
 * Пороги block_repeat по типу темы.
 * Калибровка 2026-07-26: 426 пар, 10 реальных повторов (8 verdict).
 * Старый 0.88/0.22 → FP≈42; 0.90/0.28 → TP=8/10, FP=8.
 * verdict/scandal — чувствительнее; transfer/event/number — выше (повторов почти нет).
 */
export const REPEAT_THRESHOLDS: Record<string, { sem: number; lex: number }> = {
  verdict: { sem: 0.9, lex: 0.28 },
  scandal: { sem: 0.92, lex: 0.28 },
  transfer: { sem: 0.92, lex: 0.3 },
  number: { sem: 0.91, lex: 0.3 },
  tactical: { sem: 0.91, lex: 0.28 },
  event: { sem: 0.92, lex: 0.3 },
};
export const DEFAULT_REPEAT = { sem: 0.9, lex: 0.28 };

export const ECHO_THRESHOLDS: Record<string, { sem: number; lex: number }> = {
  scandal: { sem: 0.9, lex: 0.2 },
  verdict: { sem: 0.89, lex: 0.18 },
  transfer: { sem: 0.87, lex: 0.18 },
  number: { sem: 0.87, lex: 0.18 },
  tactical: { sem: 0.88, lex: 0.18 },
  event: { sem: 0.87, lex: 0.18 },
};
export const DEFAULT_ECHO = { sem: 0.87, lex: 0.18 };

export interface VoicePhrase {
  text: string;
  start_sec: number;
  end_sec: number;
  note?: string;
}

export interface VoiceCheckInput {
  hook: string;
  phrases: VoicePhrase[];
  duration_sec: number;
  heroNames: string[];
  speakerNames: string[];
  nameWhitelist: string[];
  topicType?: string | null;
  /** Текст CTA — исключается из pairwise repeat */
  cta?: string;
  durationMin?: number;
  durationMax?: number;
  montageNotes?: string[];
  /** Override порогов (калибровка / тесты) */
  echoThreshold?: number;
  repeatThreshold?: number;
}

export interface VoiceCheckFail {
  code: string;
  detail: string;
}

export interface VoiceCheckResult {
  ok: boolean;
  fails: VoiceCheckFail[];
  copyrightBump?: "yellow" | "red";
}

function findNamePos(text: string, names: string[]): { name: string; index: number } | null {
  const lower = text.toLowerCase();
  let best: { name: string; index: number } | null = null;
  for (const n of names) {
    const needle = n.toLowerCase().trim();
    if (needle.length < 3) continue;
    const idx = lower.indexOf(needle);
    if (idx < 0) continue;
    if (!best || idx < best.index) best = { name: n, index: idx };
  }
  return best;
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Детерминированный голос-чек (async — семантический cosine). */
export async function runVoicePostCheck(input: VoiceCheckInput): Promise<VoiceCheckResult> {
  const fails: VoiceCheckFail[] = [];
  const phrases = input.phrases.filter((p) => p.text?.trim());
  const voiceText = [input.hook, ...phrases.map((p) => p.text)].join("\n");
  const durationMin = input.durationMin ?? 55;
  const durationMax = input.durationMax ?? 75;
  const topicType = input.topicType ?? "event";
  const echoTh =
    input.echoThreshold != null
      ? { sem: input.echoThreshold, lex: DEFAULT_ECHO.lex }
      : (ECHO_THRESHOLDS[topicType] ?? DEFAULT_ECHO);
  const repeatTh =
    input.repeatThreshold != null
      ? { sem: input.repeatThreshold, lex: DEFAULT_REPEAT.lex }
      : (REPEAT_THRESHOLDS[topicType] ?? DEFAULT_REPEAT);

  BUREAUCRACY_STOP.lastIndex = 0;
  const bur = voiceText.match(BUREAUCRACY_STOP);
  if (bur?.length) {
    fails.push({
      code: "bureaucracy",
      detail: `стоп-лист: ${[...new Set(bur.map((x) => x.toLowerCase()))].join(", ")}`,
    });
  }

  ANNOUNCER_CLICHE.lastIndex = 0;
  const cliche = voiceText.match(ANNOUNCER_CLICHE);
  if (cliche?.length) {
    fails.push({
      code: "announcer_cliche",
      detail: [...new Set(cliche.map((x) => x.toLowerCase()))].join(", "),
    });
  }

  SMALL_MEDIA_STOP.lastIndex = 0;
  const media = voiceText.match(SMALL_MEDIA_STOP);
  if (media?.length) {
    fails.push({
      code: "small_media",
      detail: `в озвучке: ${[...new Set(media.map((x) => x.toLowerCase()))].join(", ")}`,
    });
  }

  const lastEnd = phrases.reduce((m, p) => Math.max(m, p.end_sec || 0), 0);
  const dur = input.duration_sec || lastEnd;
  if (dur < durationMin || dur > durationMax) {
    fails.push({
      code: "duration",
      detail: `${dur}с вне окна ${durationMin}–${durationMax}`,
    });
  }

  if (input.heroNames.length > 0 && input.hook.trim()) {
    const sents = splitSentences(input.hook);
    if (sents.length >= 2) {
      const early = sents.slice(0, -1).join(" ");
      const last = sents[sents.length - 1]!;
      const inEarly = findNamePos(early, input.heroNames);
      const inLast = findNamePos(last, input.heroNames);
      if (inEarly && !inLast) {
        fails.push({
          code: "hook_hero_early",
          detail: `«${inEarly.name}» в раннем предложении хука, не в ударе`,
        });
      } else if (!inLast) {
        fails.push({
          code: "hook_no_hero",
          detail: `в последнем предложении хука нет героя (${input.heroNames.join("/")})`,
        });
      }
    } else if (!findNamePos(input.hook, input.heroNames)) {
      fails.push({
        code: "hook_no_hero",
        detail: `в хуке нет удара с именем героя (${input.heroNames.join("/")})`,
      });
    }
  }

  // Предвычисление векторов: 1× эмбед на фразу, потом только косинусы
  const textsForEmbed = [input.hook, ...phrases.map((p) => p.text)];
  const semVecs = await Promise.all(textsForEmbed.map((t) => embedSemantic(t)));
  const lexVecs = textsForEmbed.map((t) => embedNgram(t));

  if (phrases.length >= 2) {
    const cos = cosineSimilarity(semVecs[0]!, semVecs[2]!); // hook vs block2 (index 1 in phrases → 2 in texts)
    const lex = cosineSimilarity(lexVecs[0]!, lexVecs[2]!);
    if (cos >= echoTh.sem && lex >= echoTh.lex) {
      fails.push({
        code: "block2_echo_lead",
        detail: `semantic=${cos.toFixed(2)} lex=${lex.toFixed(2)} (≥${echoTh.sem}/${echoTh.lex}, ${topicType})`,
      });
    }
  }

  if (input.speakerNames.length > 0 && phrases.length >= 2) {
    const mid = phrases
      .slice(1, 3)
      .map((p) => p.text)
      .join(" ");
    if (!findNamePos(mid, input.speakerNames)) {
      fails.push({
        code: "no_speaker_context",
        detail: `в блоках 2–3 нет спикера (${input.speakerNames.join("/")})`,
      });
    }
  }

  for (let i = 0; i < phrases.length; i++) {
    if (isCtaPhrase(phrases[i]!.text, input.cta)) continue;
    for (let j = i + 1; j < phrases.length; j++) {
      if (isCtaPhrase(phrases[j]!.text, input.cta)) continue;
      const cos = cosineSimilarity(semVecs[i + 1]!, semVecs[j + 1]!);
      const lex = cosineSimilarity(lexVecs[i + 1]!, lexVecs[j + 1]!);
      if (cos >= repeatTh.sem && lex >= repeatTh.lex) {
        fails.push({
          code: "block_repeat",
          detail: `блоки ${i + 1} и ${j + 1}: sem=${cos.toFixed(2)} lex=${lex.toFixed(2)} (≥${repeatTh.sem}/${repeatTh.lex}, ${topicType}) · «${phrases[i]!.text.slice(0, 40)}…» / «${phrases[j]!.text.slice(0, 40)}…»`,
        });
      }
    }
  }

  // Обрубки: частицы + дефисы
  if (input.nameWhitelist.length > 0) {
    const PARTICLES = new Set(["де", "да", "ди", "ван", "фон", "ле", "ла", "аль", "эль", "о"]);
    const allowedShort = new Set(
      [...input.heroNames, ...input.speakerNames].map((n) => n.toLowerCase()),
    );
    const voiceLower = voiceText.toLowerCase();
    const stubs: string[] = [];
    for (const full of input.nameWhitelist) {
      if (full.includes("-")) {
        const parts = full.split("-").map((p) => p.trim()).filter(Boolean);
        const last = parts[parts.length - 1]!;
        if (last.length >= 4 && !allowedShort.has(last.toLowerCase())) {
          const lastRe = new RegExp(
            `(^|[^а-яёa-z])${escapeRe(last.slice(0, Math.max(4, last.length - 1)))}[а-яёa-z]{0,3}([^а-яёa-z]|$)`,
            "i",
          );
          const fullRe = new RegExp(escapeRe(full.replace(/-/g, "[-\\s]?")), "i");
          if (lastRe.test(voiceLower) && !fullRe.test(voiceLower)) {
            stubs.push(`${last} (нужно: ${full})`);
          }
        }
      }
      const parts = full.split(/\s+/).filter(Boolean);
      if (parts.length < 2) continue;
      const last = parts[parts.length - 1]!;
      const prev = parts[parts.length - 2]!;
      if (!PARTICLES.has(prev.toLowerCase())) continue;
      if (last.length < 4) continue;
      if (allowedShort.has(last.toLowerCase())) continue;
      const lastRe = new RegExp(
        `(^|[^а-яёa-z])${escapeRe(last.slice(0, Math.max(4, last.length - 1)))}[а-яёa-z]{0,3}([^а-яёa-z]|$)`,
        "i",
      );
      const fullRe = new RegExp(
        `(^|[^а-яёa-z])${escapeRe(prev)}\\s+${escapeRe(last.slice(0, Math.max(4, last.length - 1)))}[а-яёa-z]{0,3}([^а-яёa-z]|$)`,
        "i",
      );
      if (lastRe.test(voiceLower) && !fullRe.test(voiceLower)) {
        stubs.push(`${last} (нужно: ${prev} ${last})`);
      }
    }
    if (stubs.length) {
      fails.push({
        code: "unknown_or_stub_name",
        detail: [...new Set(stubs)].join(", "),
      });
    }
  }

  // Полное имя героя > 2 раз = маркер машинности
  if (input.heroNames.length > 0) {
    const fullNames = input.heroNames
      .map((n) => n.trim())
      .filter((n) => n.split(/\s+/).length >= 2);
    for (const full of fullNames) {
      const re = new RegExp(`(^|[^а-яёa-z])${escapeRe(full)}([^а-яёa-z]|$)`, "gi");
      const count = (voiceText.match(re) ?? []).length;
      if (count > 2) {
        fails.push({
          code: "hero_name_overused",
          detail: `«${full}» ${count}× (макс 2; дальше — фамилия/роль/он)`,
        });
        break;
      }
    }
  }

  let copyrightBump: "yellow" | "red" | undefined;
  const montageBlob = [...(input.montageNotes ?? []), voiceText].join("\n");
  if (CUT_MARKERS.test(montageBlob)) {
    copyrightBump = /нарезк|хайлайт|highlight|повтор\s+гола/i.test(montageBlob)
      ? "red"
      : "yellow";
  }

  return { ok: fails.length === 0, fails, copyrightBump };
}

export function extractProperNames(...texts: string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    const m = t.match(
      /[А-ЯЁ][а-яё]{2,}(?:-[А-ЯЁ][а-яё]+)?(?:\s+[А-ЯЁ][а-яё]+(?:-[А-ЯЁ][а-яё]+)?)?|[A-Z][a-z]{2,}(?:-[A-Z][a-z]+)?(?:\s+[A-Z][a-z]+)?/g,
    );
    if (!m) continue;
    for (const x of m) {
      if (x.length >= 3) out.add(x);
    }
  }
  return [...out];
}
