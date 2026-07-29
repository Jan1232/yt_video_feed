/** Достаёт первый JSON-объект/массив из ответа модели. */
export function extractJson<T>(text: string): T {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = (fence?.[1]?.trim() ?? trimmed).trim();
  const startObj = raw.indexOf("{");
  const startArr = raw.indexOf("[");
  let start = -1;
  let open: "{" | "[" = "{";
  let close: "}" | "]" = "}";
  if (startObj >= 0 && (startArr < 0 || startObj < startArr)) {
    start = startObj;
  } else if (startArr >= 0) {
    start = startArr;
    open = "[";
    close = "]";
  }
  if (start < 0) throw new Error(`No JSON in LLM response: ${raw.slice(0, 120)}`);

  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) {
        return JSON.parse(raw.slice(start, i + 1)) as T;
      }
    }
  }
  throw new Error(`Unbalanced JSON in LLM response: ${raw.slice(0, 120)}`);
}
