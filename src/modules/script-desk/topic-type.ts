/** Единый классификатор типа темы — управляет воронкой, хуком и слотами. */

export const TOPIC_TYPES = [
  "verdict",
  "number",
  "scandal",
  "transfer",
  "event",
  "tactical",
] as const;

export type TopicType = (typeof TOPIC_TYPES)[number];

/** Слоты, уместные для типа (остальные — пропуск по умолчанию). */
export const SLOTS_BY_TYPE: Record<TopicType, string[]> = {
  verdict: ["stake", "quote", "contrast", "twist"],
  number: ["number", "stake", "contrast", "consequence"],
  scandal: ["stake", "rule", "quote", "twist"],
  transfer: ["number", "big_source", "consequence", "stake"],
  event: ["when_where", "stake", "consequence", "twist"],
  tactical: ["contrast", "number", "twist", "stake"],
};

export function topicTypeForPrompt(): string {
  return [
    "topic_type — РОВНО одно из:",
    TOPIC_TYPES.join(" | "),
    "verdict — авторитет/цитата вынесли вердикт (Пети о Кейне).",
    "number — цифра, рекорд, стата.",
    "scandal — судья/конфликт/регламент.",
    "transfer — переход/деньги/контракт.",
    "event — событие/состав/матч/исключение.",
    "tactical — разбор игры/схемы.",
  ].join("\n");
}

export function funnelHintsForType(type: TopicType, title: string): string[] {
  const t = title.slice(0, 60);
  switch (type) {
    case "verdict":
      return [
        t,
        `${t} цитата интервью`,
        `почему ${t}`,
        `${t} реакция`,
        `${t} quote interview`,
      ];
    case "number":
      return [
        t,
        `${t} статистика`,
        `${t} цифры рекорд`,
        `${t} Transfermarkt OR FBref`,
        `${t} stats`,
      ];
    case "scandal":
      return [
        t,
        `${t} правило регламент`,
        `${t} судья VAR`,
        `${t} реакция клуба`,
        `${t} referee`,
      ];
    case "transfer":
      return [
        t,
        `${t} сумма отступные`,
        `${t} Romano OR Transfermarkt`,
        `${t} контракт`,
        `${t} transfer fee`,
      ];
    case "tactical":
      return [
        t,
        `${t} тактика схема`,
        `${t} разбор xG`,
        `${t} почему`,
        `${t} tactical analysis`,
      ];
    case "event":
    default:
      return [
        t,
        `${t} официально`,
        `почему ${t}`,
        `${t} заявление`,
        `${t} official statement`,
      ];
  }
}
