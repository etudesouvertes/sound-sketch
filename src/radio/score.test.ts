import { describe, expect, it } from "vitest";
import { BAR, hashRandom, newSeed, type ScoreSlot, scoreState, type ScoreWidths, seededRandom, seedNumber } from "./score";

// 「みんなで鳴らす」は、端末どうしが通信せずに、種と時刻だけから同じ動きをする。
// 古い版のページを開いたままの端末と新しい版の端末が混ざっても揃うよう、乱数と楽譜の値そのものを固定して確かめる。
// ここの値が変わるときは、楽譜の作りを変えたとき（以前の楽譜とは揃わなくなる）。意図した変更かを確かめてから更新する

const SLOTS: ScoreSlot[] = [
  { pos: 0.1, kind: "station" },
  { pos: 0.32, kind: "carrier" },
  { pos: 0.55, kind: "station" },
  { pos: 0.81, kind: "station" },
];
const WIDTHS: ScoreWidths = { tune: 0.02, whistle: 0.06, whistleSteps: 8 };
// 今ごろの時刻（2026 年 12 月）。小節の番号が 32 ビットに収まらない大きさで確かめる
const NOW = 1_798_000_000;

const state = (time: number, part = 0, seed = "abc123") => scoreState(seed, part, SLOTS, WIDTHS, time);

describe("hashRandom", () => {
  it("同じ数からは、いつも同じ値になる", () => {
    expect([hashRandom(1), hashRandom(1, 2, 3), hashRandom(seedNumber("abc123"), 0, 299_666_666, 1)]).toMatchInlineSnapshot(`
      [
        0.915902043459937,
        0.040744424099102616,
        0.4152662199921906,
      ]
    `);
    expect(seedNumber("abc123")).toMatchInlineSnapshot(`951228933`);
  });

  it("0 以上 1 未満に収まり、偏らない", () => {
    const values = Array.from({ length: 10_000 }, (_, i) => hashRandom(42, i));
    expect(Math.min(...values)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...values)).toBeLessThan(1);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    expect(mean).toBeCloseTo(0.5, 1);
  });

  it("32 ビットを超える数の上の桁も、値に効く", () => {
    expect(hashRandom(5)).not.toBe(hashRandom(5 + 2 ** 32));
  });

  it("seededRandom は、同じ種から同じ列を返す", () => {
    const a = seededRandom(7, 1);
    const b = seededRandom(7, 1);
    expect(Array.from({ length: 5 }, a)).toEqual(Array.from({ length: 5 }, b));
  });
});

describe("newSeed", () => {
  it("6 文字の英数字", () => {
    for (let i = 0; i < 100; i++) expect(newSeed()).toMatch(/^[0-9a-z]{6}$/);
  });
});

describe("scoreState", () => {
  it("種・パート・時刻が同じなら、同じ状態になる（値も固定）", () => {
    expect([state(NOW), state(NOW + 37.5, 1), state(NOW + 600, 2, "zz9")]).toMatchInlineSnapshot(`
      [
        {
          "pos": 0.6220375562552363,
          "target": 0.5423406797926873,
          "volume": 0,
        },
        {
          "pos": 0.8103792193923146,
          "target": 0.8103792193923146,
          "volume": 0.35,
        },
        {
          "pos": 0.3087246582033435,
          "target": 0.14875,
          "volume": 0.85,
        },
      ]
    `);
  });

  it("パートが違えば、違う動きになる", () => {
    const times = Array.from({ length: 50 }, (_, i) => NOW + i * BAR);
    expect(times.map((t) => state(t, 0).target)).not.toEqual(times.map((t) => state(t, 1).target));
  });

  it("針はダイヤルの中、音量は 0〜1 に収まる", () => {
    for (let t = NOW; t < NOW + 3600; t += 0.7) {
      const s = state(t);
      expect(s.pos).toBeGreaterThanOrEqual(0);
      expect(s.pos).toBeLessThanOrEqual(1);
      expect(s.volume).toBeGreaterThanOrEqual(0);
      expect(s.volume).toBeLessThanOrEqual(1);
    }
  });

  it("針は飛ばずに動き、次に回し始める前に行き先に着いている", () => {
    const dt = 0.25;
    let previous = state(NOW);
    for (let t = NOW + dt; t < NOW + 3600; t += dt) {
      const s = state(t);
      // 回す速さは、どれだけ速くても 1 秒にダイヤル幅 1 まで
      expect(Math.abs(s.pos - previous.pos)).toBeLessThanOrEqual(dt + 1e-9);
      // 行き先が変わった（回し始めた）なら、その直前には前の行き先に着いていた
      if (s.target !== previous.target) expect(previous.pos).toBeCloseTo(previous.target, 9);
      previous = s;
    }
  });

  it("音量も飛ばずに移る", () => {
    const dt = 0.25;
    let previous = state(NOW).volume;
    for (let t = NOW + dt; t < NOW + 3600; t += dt) {
      const volume = state(t).volume;
      // 3 秒かけて移すので、0.25 秒で変わるのは最大でも 1/12
      expect(Math.abs(volume - previous)).toBeLessThanOrEqual(dt / 3 + 1e-9);
      previous = volume;
    }
  });
});
