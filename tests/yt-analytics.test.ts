import { describe, it, expect } from "vitest";
import { parseIsoDuration, retentionAt3s } from "../src/modules/yt-analytics/index.js";

describe("yt-analytics utils", () => {
  it("parseIsoDuration", () => {
    expect(parseIsoDuration("PT45S")).toBe(45);
    expect(parseIsoDuration("PT1M5S")).toBe(65);
    expect(parseIsoDuration("PT1H2M3S")).toBe(3723);
  });

  it("retentionAt3s picks nearest elapsed point", () => {
    // Short 40s → 3s = 0.075 of video
    const curve = [
      { elapsed: 0.0, ratio: 1.0 },
      { elapsed: 0.05, ratio: 0.82 },
      { elapsed: 0.1, ratio: 0.71 },
      { elapsed: 0.5, ratio: 0.4 },
    ];
    const r = retentionAt3s(curve, 40);
    expect(r).toBeCloseTo(0.82);
  });
});
