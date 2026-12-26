import { describe, expect, it } from "vitest";
import { pitchAt, pitchesOf, pitchIndexAt, ROOTS, SCALES, visiblePitches } from "./scales";

const scale = (id: string) => SCALES.find((s) => s.id === id)!;

describe("SCALES", () => {
  it("id が重ならない", () => {
    const ids = SCALES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("どのスケールも主音 0 から始まり、1 オクターブの中で上がっていく", () => {
    for (const s of SCALES) {
      expect(s.steps[0], s.id).toBe(0);
      for (let i = 1; i < s.steps.length; i++) expect(s.steps[i], s.id).toBeGreaterThan(s.steps[i - 1]);
      expect(s.steps.at(-1)!, s.id).toBeLessThan(12);
    }
  });
});

describe("pitchesOf", () => {
  it("7 オクターブ分を、低い順に並べる", () => {
    for (const s of SCALES) {
      for (const root of ROOTS) {
        const pitches = pitchesOf(s, root);
        expect(pitches).toHaveLength(7 * s.steps.length);
        for (let i = 1; i < pitches.length; i++) expect(pitches[i].freq).toBeGreaterThan(pitches[i - 1].freq);
      }
    }
  });

  it("A の主音は、A4 = 440 Hz を含む", () => {
    const a4 = pitchesOf(scale("major-pentatonic"), "A").find((p) => p.label === "A4");
    expect(a4).toMatchObject({ isRoot: true });
    expect(a4!.freq).toBeCloseTo(440, 9);
  });

  it("音名は最も近い平均律の音で、外れた音には ↑↓ を付ける", () => {
    expect(pitchesOf(scale("ryukyu"), "C").slice(15, 20).map((p) => p.label)).toEqual(["C4", "E4", "F4", "G4", "B4"]);
    // ラストの 3.5 と 10.5 は四分音
    expect(pitchesOf(scale("rast"), "C").slice(21, 28).map((p) => p.label)).toEqual([
      "C4", "D4", "E4↓", "F4", "G4", "A4", "B4↓",
    ]);
  });
});

describe("visiblePitches", () => {
  const all = pitchesOf(scale("minyo"), "D");
  const perOctave = 5;

  it("3 オクターブ分を切り出す", () => {
    expect(visiblePitches(all, 0)).toHaveLength(3 * perOctave);
  });

  it("1 オクターブずらすと、同じ並びが 2 倍の高さになる", () => {
    const middle = visiblePitches(all, 0);
    const up = visiblePitches(all, 1);
    up.forEach((p, i) => expect(p.freq).toBeCloseTo(middle[i].freq * 2, 6));
  });

  it("半端なずらし方でも、スケールの音だけを返す", () => {
    const freqs = new Set(all.map((p) => p.freq));
    for (const register of [-1.7, -0.5, 0.3, 1.25]) {
      const pitches = visiblePitches(all, register);
      expect(pitches).toHaveLength(3 * perOctave);
      for (const p of pitches) expect(freqs.has(p.freq)).toBe(true);
    }
  });

  it("ずらせるのは上下 2 オクターブまで", () => {
    expect(visiblePitches(all, 5)).toEqual(visiblePitches(all, 2));
    expect(visiblePitches(all, -5)).toEqual(visiblePitches(all, -2));
  });
});

describe("pitchIndexAt / pitchAt", () => {
  it("画面の上ほど高い音で、端は範囲に収める", () => {
    expect(pitchIndexAt(0, 100, 10)).toBe(10); // 上の端は範囲の外になり、pitchAt で最後の音にする
    expect(pitchIndexAt(99, 100, 10)).toBe(0);
    const pitches = pitchesOf(scale("ritsu"), "C");
    expect(pitchAt(pitches, -3)).toBe(pitches[0]);
    expect(pitchAt(pitches, 999)).toBe(pitches.at(-1));
  });
});
