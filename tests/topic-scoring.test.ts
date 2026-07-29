import { describe, it, expect } from "vitest";
import {
  extractJson,
  looksLikeOldEvent,
  weightedScore,
} from "../src/modules/topic-scoring/index.js";
import type { TopicScores } from "../src/db/types.js";

describe("topic-scoring utils", () => {
  it("extractJson from fenced response", () => {
    const raw = `Вот результат:\n\`\`\`json\n[{"cluster_id":1,"pass":true,"reason":"ok"}]\n\`\`\``;
    const parsed = extractJson<Array<{ cluster_id: number; pass: boolean }>>(raw);
    expect(parsed[0]!.pass).toBe(true);
    expect(parsed[0]!.cluster_id).toBe(1);
  });

  it("weightedScore applies negative saturation", () => {
    const scores: TopicScores = {
      hook: 10,
      freshness: 10,
      reach: 10,
      controversy: 10,
      footage: 10,
      saturation: 10,
    };
    const weights = {
      hook: 1,
      freshness: 1,
      reach: 1,
      controversy: 1,
      footage: 1,
      saturation: -1.3,
    };
    const total = weightedScore(scores, weights);
    // 10*5 - 1.3*10 = 50 - 13 = 37
    expect(total).toBeCloseTo(37);
  });

  it("looksLikeOldEvent catches Simons/PSG 2019-style retros", () => {
    const now = new Date("2026-07-25T12:00:00Z");
    expect(
      looksLikeOldEvent(
        "Хави Симонс рассказал, как тренировался с Месси в ПСЖ после перехода в 2019",
        now,
      ),
    ).toBe(true);
    expect(looksLikeOldEvent("Трансфер Неймара в ПСЖ за 222 млн в 2017 году", now)).toBe(true);
    expect(looksLikeOldEvent("Он ушёл из академии лет назад", now)).toBe(true);
  });

  it("looksLikeOldEvent allows current / last-season years", () => {
    const now = new Date("2026-07-25T12:00:00Z");
    expect(looksLikeOldEvent("Реал подписывает Диоманде — новости трансфера 2026", now)).toBe(
      false,
    );
    expect(looksLikeOldEvent("Итоги сезона 2024/25 для Арсенала", now)).toBe(false);
    expect(looksLikeOldEvent("Контракт до 2025 продлён сегодня", now)).toBe(false);
  });
});
