import { describe, expect, it } from "vitest";
import { DEFAULT_LEVEL, densityLevelFactor, registerOffset } from "./levels";

describe("5 段階の設定", () => {
  it("3 が標準", () => {
    expect(DEFAULT_LEVEL).toBe(3);
    expect(registerOffset(3)).toBe(0);
    expect(densityLevelFactor(3)).toBe(1);
  });

  it("音域は 1 段階ごとに半オクターブ、1 と 5 で 1 オクターブ下・上", () => {
    expect([1, 2, 3, 4, 5].map(registerOffset)).toEqual([-1, -0.5, 0, 0.5, 1]);
  });

  it("密度は 1 で約 0.35 倍、5 で約 2.8 倍", () => {
    expect(densityLevelFactor(1)).toBeCloseTo(0.354, 3);
    expect(densityLevelFactor(5)).toBeCloseTo(2.828, 3);
  });
});
