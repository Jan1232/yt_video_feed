/** Русские подписи критериев оценки (ключи в БД остаются английскими). */
export const SCORE_LABELS_RU: Record<
  "hook" | "freshness" | "reach" | "controversy" | "footage" | "saturation",
  { short: string; full: string; hint: string }
> = {
  hook: {
    short: "хук",
    full: "Хук",
    hint: "Цепляет ли в первые 2 сек: цифра, парадокс, конфликт",
  },
  freshness: {
    short: "свежесть",
    full: "Свежесть события",
    hint: "Свежесть самого события, не даты статьи. Пересказ старого = низко/отсев",
  },
  reach: {
    short: "охват",
    full: "Охват",
    hint: "Топ-клубы / сборные vs нишевая тема",
  },
  controversy: {
    short: "спорность",
    full: "Спорность",
    hint: "Вызовет ли комменты и споры",
  },
  footage: {
    short: "материал",
    full: "Материал",
    hint: "Есть ли легальный/условно-легальный видеоряд",
  },
  saturation: {
    short: "заспам",
    full: "Заспамленность",
    hint: "Сколько уже роликов по теме (выше = хуже для нас)",
  },
};

export function scoreKeyRu(key: string): string {
  const k = key === "fresh" ? "freshness" : key === "contro" ? "controversy" : key === "sat" ? "saturation" : key;
  return SCORE_LABELS_RU[k as keyof typeof SCORE_LABELS_RU]?.short ?? key;
}
