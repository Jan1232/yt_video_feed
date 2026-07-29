/**
 * Post-check викторины: ответ не должен палиться в ранних подсказках.
 */

function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/ё/g, "е");
}

export function checkClueDifficulty(
  clues: string[],
  answer: string,
): { pass: boolean; reason?: string } {
  const answerTokens = fold(answer)
    .split(/\s+/)
    .filter((t) => t.length >= 4);
  for (let i = 0; i < clues.length - 1; i++) {
    const c = fold(clues[i]!);
    if (answerTokens.some((t) => c.includes(t))) {
      return { pass: false, reason: `подсказка ${i + 1} палит ответ` };
    }
  }
  if (clues.length < 3) return { pass: false, reason: "меньше 3 подсказок" };
  return { pass: true };
}
