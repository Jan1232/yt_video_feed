import { describe, expect, it } from "vitest";
import { checkClueDifficulty } from "../src/modules/script-desk/quiz-postcheck.js";
import { hardPrefilter } from "../src/modules/footage-scout/relevance.js";

describe("checkClueDifficulty", () => {
  it("fails when early clue leaks answer", () => {
    const r = checkClueDifficulty(
      ["Играл в Милане", "Это Кака", "Золотой мяч 2007"],
      "Кака",
    );
    expect(r.pass).toBe(false);
  });

  it("passes when answer only at the end or not in clues", () => {
    const r = checkClueDifficulty(
      ["Бразилец, Золотой мяч 2007", "Милан и Реал", "Левый полузащитник-плеймейкер"],
      "Кака",
    );
    expect(r.pass).toBe(true);
  });
});

describe("hardPrefilter", () => {
  it("drops fight compilations when topic is not about fight", () => {
    const r = hardPrefilter("El Clasico Fights Fouls", "x", "Vinicius stays at Real Madrid");
    expect(r.drop).toBe(true);
  });

  it("keeps normal titles", () => {
    const r = hardPrefilter("Zidane appointed France coach", "FFF", "Зидан возглавил Францию");
    expect(r.drop).toBe(false);
  });
});
