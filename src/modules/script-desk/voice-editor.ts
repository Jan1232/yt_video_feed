import type { AppConfig } from "../../config.js";
import type Database from "better-sqlite3";
import { chatCompletion } from "../../llm/client.js";
import { getLogger } from "../../logger.js";
import { extractJson } from "../../utils/json.js";
import { ownerVoiceForPrompt } from "./voice-rules.js";
import { hookPatternsForPrompt } from "./hook-patterns.js";
import type { VoiceCheckFail, VoicePhrase } from "./voice-postcheck.js";
import { formatFewShotForVoiceEditor } from "./voice-examples.js";

export interface VoicePackIn {
  hook: string;
  duration_sec: number;
  phrases: VoicePhrase[];
  cta: string;
  montage_notes: string[];
  titles: string[];
  description: string;
  tags: string[];
  pinned_comment: string;
  social_post: string;
  copyright: { risk: "green" | "yellow" | "red"; warnings: string[] };
}

export interface VoiceEditorResult {
  pack: VoicePackIn;
  rewrote: boolean;
}

/**
 * Редактор голоса: только тон/драматургия, факты из входного сценария = потолок.
 */
export async function agentVoiceEditor(opts: {
  config: AppConfig;
  db?: Database.Database;
  pack: VoicePackIn;
  mainEvent: string;
  topicType?: string | null;
  heroNames: string[];
  speakerNames: string[];
  verifiedClaims: string[];
  fails?: VoiceCheckFail[];
  onProgress?: (msg: string) => Promise<void>;
}): Promise<VoiceEditorResult> {
  const log = getLogger("desk-voice");
  await opts.onProgress?.(
    opts.fails?.length
      ? `🎙️ Редактор голоса: правлю по ${opts.fails.length} фейлам post-check…`
      : "🎙️ Редактор голоса: переписываю тон (факты не трогаю)…",
  );

  const fewShot = opts.db
    ? await formatFewShotForVoiceEditor(opts.db, {
        topicType: opts.topicType,
        queryText: `${opts.mainEvent}\n${opts.pack.hook}\n${opts.pack.phrases.map((p) => p.text).join(" ")}`,
        limit: 3,
      })
    : "";

  const system = [
    "Ты редактор голоса YouTube Shorts «ВСЕ НА ФУТБОЛ».",
    "Задача: переписать ТОЛЬКО тон и драматургию готового сценария.",
    "ЗАПРЕЩЕНО добавлять любой факт, которого нет во входном сценарии / verified_claims.",
    "Verified-пул — потолок. Можно переставлять, сжимать, оживлять формулировки.",
    "Имена: точность написания (не «Пауль» вместо «Де Пауль»). Полное имя героя — ≤2 раза, дальше фамилия/роль/он.",
    opts.topicType ? `Тип темы: ${opts.topicType} — выбирай соответствующий хук-паттерн.` : "",
    ownerVoiceForPrompt(),
    hookPatternsForPrompt(),
    "Верни ТОЛЬКО JSON той же схемы: script{duration_sec,hook,phrases,cta,montage_notes}, titles, description, tags, pinned_comment, social_post, copyright.",
  ]
    .filter(Boolean)
    .join("\n");

  const user = [
    `MAIN_EVENT: ${opts.mainEvent}`,
    `HERO_NAMES: ${opts.heroNames.join(", ") || "—"}`,
    `SPEAKER_NAMES: ${opts.speakerNames.join(", ") || "—"}`,
    "",
    "=== VERIFIED CLAIMS (потолок фактов) ===",
    opts.verifiedClaims.map((c, i) => `${i + 1}. ${c}`).join("\n"),
    "",
    fewShot,
    fewShot ? "" : "",
    opts.fails?.length
      ? [
          "=== POST-CHECK FAILS (ТОЧЕЧНЫЕ ЗАДАНИЯ) ===",
          ...opts.fails.map((f) => `- ${f.code}: ${f.detail}`),
          "",
          "Правила правки:",
          "• block_repeat: разведи или выкинь ОДИН из указанных блоков; остальные блоки НЕ трогай без нужды.",
          "• hero_name_overused: оставь полное имя ≤2 раз; остальное — фамилия/роль/он.",
          "• block2_echo_lead: перепиши только блок 2 как контекст спикера/героя, не эхо хука.",
          "• announcer_cliche / bureaucracy: замени штамп на живую фразу в том же месте.",
          "• Не переписывай весь пакет с нуля ради одного фейла.",
          "",
        ].join("\n")
      : "",
    "=== INPUT PACK ===",
    JSON.stringify(opts.pack, null, 2),
  ].join("\n");

  try {
    const res = await chatCompletion({
      module: "desk-voice-editor",
      model: opts.config.llm.strong_model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      maxTokens: Math.max(opts.config.llm.max_tokens_strong, 3500),
      temperature: 0.65,
    });
    const raw = extractJson<Record<string, unknown>>(res.content);
    const script = (raw.script ?? raw) as Record<string, unknown>;
    const phrasesRaw = (script.phrases as VoicePhrase[]) ?? opts.pack.phrases;
    const pack: VoicePackIn = {
      hook: String(script.hook ?? opts.pack.hook),
      duration_sec: Number(script.duration_sec ?? opts.pack.duration_sec),
      phrases: phrasesRaw.map((p, i) => ({
        text: String(p.text ?? ""),
        start_sec: Number(p.start_sec ?? i * 5),
        end_sec: Number(p.end_sec ?? i * 5 + 5),
        note: p.note ? String(p.note) : undefined,
      })),
      cta: String(script.cta ?? opts.pack.cta),
      montage_notes: Array.isArray(script.montage_notes)
        ? (script.montage_notes as string[])
        : opts.pack.montage_notes,
      titles: Array.isArray(raw.titles) ? (raw.titles as string[]) : opts.pack.titles,
      description: String(raw.description ?? opts.pack.description),
      tags: Array.isArray(raw.tags) ? (raw.tags as string[]) : opts.pack.tags,
      pinned_comment: String(raw.pinned_comment ?? opts.pack.pinned_comment),
      social_post: String(raw.social_post ?? opts.pack.social_post),
      copyright:
        (raw.copyright as VoicePackIn["copyright"]) ?? opts.pack.copyright,
    };
    return { pack, rewrote: true };
  } catch (err) {
    log.warn({ err }, "voice editor failed — keep input");
    await opts.onProgress?.(
      "⚠️ Редактор голоса споткнулся (rewrote=false) — оставляю входной сценарий.",
    );
    return { pack: opts.pack, rewrote: false };
  }
}
