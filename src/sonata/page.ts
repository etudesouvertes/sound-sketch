import * as Tone from "tone";
import "../ripples/style.css";
import "./style.css";
import { setupCanvas, setupGenerativePage } from "../generative";
import { getLang, onLangChange, t } from "../i18n";
import { setupLevel } from "../levels";
import { syncNavQuery } from "../nav";
import { clearRecords, exportCsv, exportJson, type Listening, loadRecords, midiOf, nextPlayIndex, rate, type Rating } from "./ratings";
import { flowXOf, keepRandom, musicFrom, type MovementContext, type MovementRun, seedRandom, type Sonata, type Tuning } from "./movement";
import { PIANO_CREDIT, pageLink, RECORD } from "../record";
import { drawStaff, staffTop, viewRange } from "./staff";
import { ROOTS } from "../scales";

// ソナタを鳴らすページの設定。Sonata（作曲家ごとのソナタ）と Duo（2 台のピアノのためのソナタ）が、同じ仕組みを使う
export type PageConfig = {
  page: "sonata" | "duo"; // ページの名前（sonata.html・duo.html。録音のファイル名に使う）
  works: Sonata[]; // 並べる順
  pianos: 1 | 2; // ピアノの台数。2 台のときは、I を左、II を右に置き、調律のずれと時間の揺らぎも台ごとに別にする
  title: (key: string) => string; // 楽章の始めに出す表題（key は「C Lydian」など）
};

export function sonataPage(config: PageConfig) {
  // 作曲家ごとに独立したピアノソナタ（3 楽章）。作曲家を選ぶと、I → II → III がその作曲家の作り方で続けて鳴り、
  // III が終わるとソナタも終わる。楽章は自分の流れ（始まり・盛り上がり・終わり）を持つ

  // 並びは、ページごとの順（Sonata は作曲家の生まれた年の順。main.ts）
  const SONATAS = config.works;
  const GAP_BETWEEN = 4; // 楽章のあいだの沈黙（秒）
  const GAP_BETWEEN_SONATAS = 10; // 続けて鳴らすときの、ソナタのあいだの沈黙（秒）

  // 続け方。once はソナタが終わると止まる。repeat（ずっと再生）は次の作曲家のソナタへ順に移り続け（最後の作曲家のあとは最初に戻る）、
  // shuffle（シャッフル再生）は作曲家を選ばずに混ぜた順で移り続ける。URL の ?continuous で repeat、?shuffle で shuffle から始まる
  type PlayMode = "once" | "repeat" | "shuffle";
  const query = new URLSearchParams(location.search);
  // 録音モード（?record）では、1 つのソナタだけを鳴らす（src/record.ts）
  let mode: PlayMode = RECORD ? "once" : query.has("shuffle") ? "shuffle" : query.has("continuous") ? "repeat" : "once";

  // 試すとき用: ?short を付けると、どの楽章も 5 分の 1 の長さになる（終わり方をすぐ確かめられる）
  if (query.has("short"))
    for (const s of SONATAS) for (const m of s.movements) m.duration /= 5;

  const canvas = document.querySelector<HTMLCanvasElement>("#canvas")!;
  const composerEl = document.querySelector<HTMLButtonElement>("#composer")!;
  const composersEl = document.querySelector<HTMLDivElement>("#composers")!;
  const movementEl = document.querySelector<HTMLSelectElement>("#movement")!;
  const restartEl = document.querySelector<HTMLButtonElement>("#restart")!;
  const playEl = document.querySelector<HTMLButtonElement>("#play")!;
  const stopEl = document.querySelector<HTMLButtonElement>("#stop")!;
  const repeatEl = document.querySelector<HTMLButtonElement>("#repeat")!;
  const shuffleEl = document.querySelector<HTMLButtonElement>("#shuffle")!;
  const swayEl = document.querySelector<HTMLInputElement>("#sway")!;
  const swayValueEl = document.querySelector<HTMLOutputElement>("#sway-value")!;
  const tuningEl = document.querySelector<HTMLSelectElement>("#tuning")!;
  const preparedEl = document.querySelector<HTMLInputElement>("#prepared")!;
  const seedEl = document.querySelector<HTMLInputElement>("#seed")!;
  const seedKeepEl = document.querySelector<HTMLButtonElement>("#seed-keep")!;
  const tempoEl = document.querySelector<HTMLInputElement>("#tempo")!;
  const tempoValueEl = document.querySelector<HTMLOutputElement>("#tempo-value")!;

  // --- 音 ---

  // Salamander Grand Piano の録音（短 3 度ごと）。間の音は、近い録音の速さを変えて作る（Tone.Sampler）
  const SAMPLE_NOTES: [string, string][] = [
    ["C", "C"],
    ["D#", "Ds"],
    ["F#", "Fs"],
    ["A", "A"],
  ];
  const urls: Record<string, string> = { A0: "A0.mp3", C8: "C8.mp3" };
  for (let octave = 1; octave <= 7; octave++)
    for (const [note, file] of SAMPLE_NOTES) urls[`${note}${octave}`] = `${file}${octave}.mp3`;

  const reverb = new Tone.Reverb({ decay: 3.5, wet: 0.15 }).toDestination();
  const filter = new Tone.Filter({ type: "lowpass", frequency: 6000, rolloff: -12 }).connect(reverb);
  // 時間の揺らぎ。1 音ごとのでたらめなずれではなく、ずれ自体がゆっくり変わる（しばらく前のめり、やがてもたる）。
  // - 全体の揺れ: 速さの違う 2 つの揺れ（約 1.5 秒と約 6 秒の節目を、なめらかにつなぐ）を重ねる
  // - 手の揺れ: 右手と左手（真ん中の C で分ける）が、それぞれ別にゆっくり揺れ、両手が重なる所がぴったりそろわない
  // - 和音の崩し: 同時に鳴る音は、低い音から順に少しずつ遅らせる
  // - 強さと時間: 強い音はほんの少し早く、弱い音は少し遅く（強さ 0.5 を境に、最大 ±VELOCITY_DEPTH）
  // 揺らぎの量は設定の「揺らぎ」（1〜5）で決まり、下の長さはすべて 3（標準）のときの値。1 で揺らぎなし、5 で 2 倍。
  // 音は早めには鳴らせないので、全体を揺らぎの量に合わせて遅らせ（swayBase）、その前後で動かす
  const SWAY_FACTORS = [0, 0.5, 1, 1.5, 2];
  let swayFactor = 1;
  const swayBase = () => 0.005 + 0.045 * swayFactor;
  const SWAY_DEPTH = 0.025;
  const HAND_DEPTH = 0.012;
  const VELOCITY_DEPTH = 0.012;
  const ROLL = 0.01; // 和音で、1 音ごとに遅らせる長さ（秒。少し揺らす）
  const SPLIT = 261.63; // 右手と左手の分け目（C4 の周波数）
  const swaySeed = Math.random() * 1000;
  // 整数 i ごとに決まる -1〜1 の値（同じ時刻には同じずれになるよう、記憶せずに計算で出す）
  const knot = (i: number) => {
    const x = Math.sin(i * 12.9898 + swaySeed) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  };
  const smoothNoise = (t: number) => {
    const i = Math.floor(t);
    const f = (1 - Math.cos((t - i) * Math.PI)) / 2;
    return knot(i) * (1 - f) + knot(i + 1) * f;
  };
  // shift は台ごとの揺れのずらし（2 台のピアノは、別々に揺れる。1 台目は 0）
  const swayAt = (time: number, freq: number, velocity: number, shift = 0) =>
    swayBase() +
    swayFactor *
      (-VELOCITY_DEPTH * Math.min(Math.max((velocity - 0.5) * 2, -1), 1) +
        SWAY_DEPTH * (0.6 * smoothNoise(time / 1.5 + shift) + 0.4 * smoothNoise(time / 6 + 500 + shift)) +
        HAND_DEPTH * smoothNoise(time / 1.2 + (freq < SPLIT ? 1000 : 2000) + shift));

  // 調律: 鍵ごとに決まった分だけ音程を外す（同じ鍵はいつも同じずれ）。古いピアノでは、1 つの鍵の弦どうしもそろわず、
  // わずかに高い音を重ねてうなりを出す（酒場のピアノのような響き）。ずれはセント（半音の 100 分の 1）
  const TUNINGS: Record<string, { spread: number; unison: number }> = {
    exact: { spread: 0, unison: 0 },
    loose: { spread: 8, unison: 0 },
    old: { spread: 14, unison: 12 },
  };
  let tuning = TUNINGS.exact;
  const tuningSeed = Math.random() * 1000;
  // shift は台ごとのずらし（2 台のピアノは、同じ鍵でもずれ方が違う。1 台目は 0）
  const keyOffset = (freq: number, shift = 0) => {
    const key = Math.round(12 * Math.log2(freq / 440) + 69);
    const x = Math.sin(key * 78.233 + tuningSeed + shift) * 43758.5453;
    return (x - Math.floor(x)) * 2 - 1;
  };
  const cents = (freq: number, amount: number) => freq * 2 ** (amount / 1200);

  // プリペアド・ピアノ: 弦のあいだにボルトやゴムを挟んだように、鍵ごとに決まった音色に変える。どの鍵に何を挟むかは決まった表で、
  // 同じ鍵はいつも同じ音色になる（ページを開き直しても同じ）
  // - そのまま: 何も挟まない鍵
  // - ボルト: 音が短くなり、音程の定まらない金属的な鳴りが重なる（低い鍵では銅鑼のよう）
  // - ゴム: すぐに止まる鈍い音で、音程も少し下がる（木を打つような音）
  // - ねじ: 1 つの鍵の弦どうしの音程が大きくずれ、うなりのある鐘のような音になる
  let prepared = false;
  type Preparation = { kind: "none" | "bolt" | "rubber" | "screw"; amount: number; ratio: number };
  const preparationOf = (freq: number): Preparation => {
    const key = Math.round(12 * Math.log2(freq / 440) + 69);
    const hash = (salt: number) => {
      const x = Math.sin(key * 47.853 + salt) * 43758.5453;
      return x - Math.floor(x);
    };
    const r = hash(1.7);
    const kind = r < 0.15 ? "none" : r < 0.5 ? "bolt" : r < 0.8 ? "rubber" : "screw";
    return { kind, amount: hash(5.3), ratio: [0.5, 0.71, 1, 1.41][Math.floor(hash(9.1) * 4)] };
  };
  const metal = new Tone.PolySynth(Tone.FMSynth, {
    harmonicity: 3.53,
    modulationIndex: 9,
    envelope: { attack: 0.001, decay: 0.9, sustain: 0, release: 0.4 },
    modulationEnvelope: { attack: 0.001, decay: 0.35, sustain: 0, release: 0.2 },
  });
  metal.maxPolyphony = 24;
  metal.volume.value = -24;
  const thud = new Tone.PolySynth(Tone.Synth, {
    oscillator: { type: "triangle" },
    envelope: { attack: 0.002, decay: 0.16, sustain: 0, release: 0.06 },
  });
  thud.maxPolyphony = 24;
  thud.volume.value = -14;

  type Strike = { freq: number; seconds: number; at: number; velocity?: number };

  // 楽章が指定した音の長さに、空模様による倍率を掛け、時刻に揺らぎを足して鳴らす（雨で短く、雪で長く）。
  // 和音を崩すには同時に鳴る音がそろっている必要があるので、同じ処理の中で頼まれた音をいったん貯め、まとめて鳴らす
  let sustain = 1;
  // 評価（良い・普通・ダメ）は、作品を調整するための開発用の道具。公開版と録音モードでは評価のボタンを出さず、何も記録しない
  const RATINGS = import.meta.env.DEV && !RECORD;
  // 今聴いている楽章の記録（評価のため）。楽章を始めるたびに作り直す（公開版ではいつも null）
  let listening: Listening | null = null;
  class Piano extends Tone.Sampler {
    private batch: Strike[] = [];
    shift = 0; // 台ごとの、調律のずれと時間の揺らぎのずらし

    triggerAttackRelease(...[notes, duration, time, velocity]: Parameters<Tone.Sampler["triggerAttackRelease"]>) {
      const at = time === undefined ? Tone.now() : Tone.Time(time).toSeconds();
      const list = Array.isArray(notes) ? notes : [notes];
      list.forEach((note, i) => {
        const length = Array.isArray(duration) ? duration[Math.min(i, duration.length - 1)] : duration;
        const strike = { freq: Tone.Frequency(note).toFrequency(), seconds: Tone.Time(length).toSeconds() * sustain, at, velocity };
        this.batch.push(strike);
        // 評価の記録のため、楽章が頼んだ音（揺らぎを足す前）を残す
        listening?.notes.push({ t: at - listening.startedAt, midi: midiOf(strike.freq), velocity: velocity ?? 1, seconds: strike.seconds });
      });
      if (this.batch.length === list.length) queueMicrotask(() => this.flush());
      return this;
    }

    // 頼まれた時刻が 10 ミリ秒以内の音を和音とみなし、低い音から順に遅らせる
    private flush() {
      const strikes = this.batch.sort((a, b) => a.at - b.at);
      this.batch = [];
      const chords: Strike[][] = [];
      for (const strike of strikes) {
        const chord = chords.at(-1);
        if (chord && strike.at - chord[0].at < 0.01) chord.push(strike);
        else chords.push([strike]);
      }
      for (const chord of chords) {
        chord.sort((a, b) => a.freq - b.freq);
        const roll = swayFactor * ROLL * (0.7 + 0.6 * Math.random());
        chord.forEach((s, i) => {
          const at = s.at + swayAt(s.at, s.freq, s.velocity ?? 1, this.shift) + i * roll;
          const freq = cents(s.freq, tuning.spread * keyOffset(s.freq, this.shift));
          const velocity = s.velocity ?? 1;
          if (prepared) this.strikePrepared(s.freq, freq, s.seconds, at, velocity);
          else this.strike(freq, s.seconds, at, velocity);
        });
      }
    }

    private strike(freq: number, seconds: number, at: number, velocity: number) {
      if (tuning.unison === 0) super.triggerAttackRelease(freq, seconds, at, velocity);
      else {
        super.triggerAttackRelease(freq, seconds, at, velocity * 0.85);
        super.triggerAttackRelease(cents(freq, tuning.unison), seconds, at, velocity * 0.6);
      }
    }

    // 仕掛けは、楽章が頼んだ鍵（調律でずらす前の音）で決める
    private strikePrepared(original: number, freq: number, seconds: number, at: number, velocity: number) {
      const p = preparationOf(original);
      if (p.kind === "none") this.strike(freq, seconds, at, velocity);
      else if (p.kind === "bolt") {
        this.strike(freq, Math.min(seconds, 0.4 + 1.2 * p.amount), at, velocity * 0.75);
        let ring = freq * p.ratio;
        while (ring > 3000) ring /= 2;
        metal.triggerAttackRelease(ring, 0.3 + 0.9 * p.amount, at, velocity * 0.8);
      } else if (p.kind === "rubber") {
        const low = cents(freq, -20 - 50 * p.amount);
        this.strike(low, Math.min(seconds, 0.12), at, velocity * 0.7);
        thud.triggerAttackRelease(low > 1000 ? low / 2 : low, 0.1, at, velocity);
      } else {
        const length = Math.min(seconds, 1.5);
        this.strike(cents(freq, -25 - 40 * p.amount), length, at, velocity * 0.6);
        this.strike(cents(freq, 30 + 50 * p.amount), length, at, velocity * 0.5);
      }
    }
  }
  // 2 台のときは、I を左、II を右に置く（左右に振り切らず、ヘッドホンでも聴き疲れしないくらいに）
  const pianos = Array.from({ length: config.pianos }, (_, i) => {
    const p = new Piano({ urls, baseUrl: `${import.meta.env.BASE_URL}samples/piano/`, release: 0.6 });
    p.shift = i * 3000;
    if (config.pianos === 1) p.connect(filter);
    else p.chain(new Tone.Panner(i === 0 ? -0.45 : 0.45), filter);
    // 2 台で鳴ると大きくなるので、少し下げる
    p.volume.value = config.pianos === 1 ? -4 : -6;
    return p;
  });
  const piano = pianos[0];
  const releaseAll = () => pianos.forEach((p) => p.releaseAll());
  metal.connect(filter);
  thud.connect(filter);

  // 天気: 空模様で音色の明るさと音の長さ、気温で刻みのある楽章のテンポ、雨（と密度）で音の変わる頻度、雲でリバーブが変わる。
  // 変化: 天気で決まった値を中心に、音域・音色の明るさ・リバーブがゆっくり揺れ、20 分ごとに 5 度上へ転調する
  let speed = 1;


  // 音階と主音は作曲家にまかせる（作曲家を変えると両方変わる）。URL の ?composer=satie などで作曲家を選んで開ける。
  // 録音モードで作曲家を選ばなかったときは、でたらめに選ぶ
  let sonata =
    SONATAS.find((s) => s.id === query.get("composer")) ?? (RECORD ? SONATAS[Math.floor(Math.random() * SONATAS.length)] : SONATAS[0]);
  const page = setupGenerativePage({
    fixedScale: () => ({ scale: sonata.scale, root: sonata.root }),
    // 響き 3 の深さ（天気を使わないときは、標準の雲の分を足しておよそ 0.3）
    reverb: { node: reverb, wet: 0.05, decay: 3.5 },
    applyParams: (params) => {
      filter.frequency.rampTo(6000 * 2 ** (params.drift.brightness + params.mood.brightness), params.ramp);
      speed = params.mood.speed;
      sustain = params.mood.sustain;
    },
    // 録音モード: ソナタを I から終わりまで録る。題は楽章の始めの表題（drawTitle）と同じ言葉にする
    recording: {
      ready: () => pianoLoaded,
      start: () => request(0),
      ended: () => ended,
      info: () => {
        const op = fixedSeed() ?? seed;
        return {
          slug: `${config.page}-${sonata.id}-op${op}`,
          title: `${config.title(keyName(sonata))}, Op. ${op} — ${sonata.credit?.en ?? `after ${sonata.composer.en}`}`,
          link: `${pageLink}?composer=${sonata.id}&seed=${op}`,
          credits: [PIANO_CREDIT],
          details: { movements: sonata.movements.map((m) => ({ title: m.title.en, seconds: m.duration })) },
        };
      },
    },
  });
  const { transport } = page;

  const swayLevel = setupLevel(swayEl, swayValueEl, "sway", (level) => (swayFactor = SWAY_FACTORS[level - 1]));
  swayFactor = SWAY_FACTORS[swayLevel - 1];

  // 調律とプリペアド・ピアノは、作曲家ごとに初めの値がある（ナンカロウは古いピアノ、ケージはプリペアド・ピアノ。ほかはぴったり・切）。
  // 作曲家を移すと、その作曲家の値に切り替わる。変えた値は、ページを開いているあいだ作曲家ごとに覚えておき、戻ったときに使う
  const soundChoices = new Map<string, { tuning: Tuning; prepared: boolean }>();
  const applySound = () => {
    const choice = soundChoices.get(sonata.id) ?? { tuning: sonata.tuning ?? "exact", prepared: sonata.prepared ?? false };
    tuningEl.value = choice.tuning;
    preparedEl.checked = choice.prepared;
    tuning = TUNINGS[choice.tuning];
    prepared = choice.prepared;
  };
  const chooseSound = () => {
    soundChoices.set(sonata.id, { tuning: tuningEl.value as Tuning, prepared: preparedEl.checked });
    applySound();
  };
  tuningEl.addEventListener("change", chooseSound);
  preparedEl.addEventListener("change", chooseSound);
  applySound();
  // 前は調律を URL (?tuning=…) に残していた。作曲家ごとの値になったので、残っていれば消す
  if (query.has("tuning")) {
    const url = new URL(location.href);
    url.searchParams.delete("tuning");
    history.replaceState(null, "", url);
    syncNavQuery();
  }

  tempoEl.addEventListener("input", () => (tempoValueEl.value = tempoEl.value));
  tempoValueEl.value = tempoEl.value;

  const context: MovementContext = {
    piano,
    pianos,
    transport,
    pitches: page.pitches,
    density: page.autoDensity,
    bpm: () => Number(tempoEl.value) * speed,
  };

  // --- 作曲家と楽章 ---

  // 実在の曲と思われないよう、作曲家は「〜の手法による」「after 〜」と書く
  // （credit のある作品は、その言葉をそのまま出す）
  const afterComposer = (s: Sonata) => (s.credit ? t(s.credit) : t({ ja: `${s.composer.ja}の手法による`, en: `after ${s.composer.en}` }));

  // 選択の表示は、いま鳴らしているソナタ（sonata）に合わせる。
  // ブラウザが再読み込みや「戻る」で選択だけを前の値に戻すことがあるので、autocomplete="off" でも防いでいる
  function fillSelects() {
    // バーのボタンには頭文字を出し、フルネームは重ねたときの表示（title）に残す
    composerEl.textContent = `${sonata.initials} ▾`;
    composerEl.title = afterComposer(sonata);
    if (!composersEl.hidden) fillComposers();
    const movement = movementEl.value || "0";
    movementEl.replaceChildren(...sonata.movements.map((m, i) => new Option(t(m.title), String(i))));
    movementEl.value = movement;
  }
  fillSelects();
  onLangChange(fillSelects);

  // --- 種 ---

  // 演奏ごとに 5 桁の種を決め、楽章の乱数はこの種と作曲家・楽章から決める（同じ種・同じ設定なら同じ演奏になる）。
  // 画面と設定では「作品番号（Op.）」と呼ぶ。設定で種を入れると、その種で固定する（URL の ?seed=… に残る）。空なら、I から始めるたびに新しい種を引く。
  // 天気・変化・音域・密度・テンポが違うと、同じ種でも違う演奏になる
  const newSeed = () => String(10000 + Math.floor(Math.random() * 90000));
  let seed = newSeed();
  const fixedSeed = () => (/^\d{1,5}$/.test(seedEl.value) ? seedEl.value : null);
  const seedFromUrl = query.get("seed");
  if (seedFromUrl && /^\d{1,5}$/.test(seedFromUrl)) seedEl.value = seedFromUrl;
  const writeSeed = () => {
    const url = new URL(location.href);
    if (fixedSeed()) url.searchParams.set("seed", fixedSeed()!);
    else url.searchParams.delete("seed");
    history.replaceState(null, "", url);
    syncNavQuery();
  };
  const seedPlaceholder = () => (seedEl.placeholder = t({ ja: "毎回変える", en: "new each time" }));
  seedPlaceholder();
  onLangChange(seedPlaceholder);
  seedEl.addEventListener("input", () => {
    seedEl.value = seedEl.value.replace(/\D/g, "");
    writeSeed();
  });
  seedKeepEl.addEventListener("click", () => {
    seedEl.value = seed;
    writeSeed();
  });
  writeSeed();

  // --- 評価 ---

  // 楽章を始めるときに、評価のための記録を作る。設定と天気は、始めたときの値を残す
  const value = (id: string) => document.querySelector<HTMLInputElement | HTMLSelectElement>(`#${id}`)?.value ?? "";
  const checked = (id: string) => document.querySelector<HTMLInputElement>(`#${id}`)?.checked ?? false;
  function newListening(i: number): Listening {
    const previous = listening ? `${listening.composer}:${listening.movement}` : null;
    const root = page.pitches().find((p) => p.isRoot);
    const { icon, ...mood } = page.mood() as ReturnType<typeof page.mood> & { icon?: string };
    return {
      runId: `${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
      seed,
      seedFixed: fixedSeed() !== null,
      composer: sonata.id,
      movement: i,
      title: sonata.movements[i].title.ja,
      planned: sonata.movements[i].duration,
      startedAt: Tone.now(),
      finishedAt: null,
      notes: [],
      clicks: 0,
      previous,
      playIndex: nextPlayIndex(),
      rootPc: root ? ((Math.round(midiOf(root.freq)) % 12) + 12) % 12 : 0,
      settings: {
        scale: sonata.scale.id,
        root: sonata.root,
        register: Number(value("register")),
        density: Number(value("density")),
        reverb: Number(value("reverb")),
        sway: Number(value("sway")),
        tuning: value("tuning"),
        prepared: checked("prepared"),
        tempo: Number(value("tempo")),
        weather: checked("weather"),
        drift: checked("drift"),
        driftSpeed: value("drift-speed"),
      },
      mood: page.weatherOn() ? { icon: icon ?? "", ...mood } : null,
    };
  }

  // 評価のボタンは、楽章を始めてから次の楽章を始めるまで出す（楽章のあいだの沈黙や、終わったあとも評価できる）。
  // 公開版のビルドでは、評価のボタンと記録の書き出しを HTML から外している
  const ratingEl = document.querySelector<HTMLDivElement>("#rating");
  const ratingButtons = [...(ratingEl?.querySelectorAll<HTMLButtonElement>("button[data-rating]") ?? [])];
  function showRating() {
    if (!ratingEl) return;
    ratingEl.hidden = listening === null;
    for (const b of ratingButtons) b.setAttribute("aria-pressed", "false");
  }
  function rateNow(rating: Rating) {
    if (!listening) return;
    rate(listening, rating, Tone.now());
    for (const b of ratingButtons) b.setAttribute("aria-pressed", String(b.dataset.rating === rating));
    updateRatingCount();
  }
  for (const b of ratingButtons) b.addEventListener("click", () => rateNow(b.dataset.rating as Rating));
  const ratingCountEl = document.querySelector<HTMLOutputElement>("#rating-count");
  const updateRatingCount = () => {
    if (ratingCountEl) ratingCountEl.value = String(loadRecords().length);
  };
  if (RATINGS) {
    // キーの 1・2・3 でも評価できる（入力欄や選択にいるときは除く）
    window.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      const rating = ({ "1": "good", "2": "ok", "3": "bad" } as const)[e.key as "1" | "2" | "3"];
      if (rating) rateNow(rating);
    });
    updateRatingCount();
    document.querySelector("#rating-json")!.addEventListener("click", exportJson);
    document.querySelector("#rating-csv")!.addEventListener("click", exportCsv);
    document.querySelector("#rating-clear")!.addEventListener("click", () => {
      if (!confirm(t({ ja: "評価の記録をすべて消します。よろしいですか？", en: "Delete all ratings?" }))) return;
      clearRecords();
      updateRatingCount();
      for (const b of ratingButtons) b.setAttribute("aria-pressed", "false");
    });
  }

  // 今の楽章。null のときは、始まる前か、ソナタが終わったあと
  let index = 0;
  let run: MovementRun | null = null;
  let startedAt = 0;
  let nextAt = Infinity; // 楽章のあいだの沈黙が明ける時刻
  let ended = false;
  let nextIndex = 0; // 沈黙が明けたら始める楽章

  function startMovement(i: number) {
    run?.stop();
    releaseAll();
    index = i;
    movementEl.value = String(i);
    seed = fixedSeed() ?? seed;
    seedRandom(`${seed}:${sonata.id}:${i}`);
    listening = RATINGS ? newListening(i) : null;
    showRating();
    run = sonata.movements[i].start(context);
    startedAt = Tone.now();
    nextAt = Infinity;
    ended = false;
    markComposers();
  }

  // 鳴らすよう頼まれた楽章。音を出せる状態になり、ピアノの録音を読み終えたところで始める（null なら頼まれていない）。
  // iPhone では、触れた瞬間でなく指を離したときに音を出せるようになるなど、頼んだ時点ではまだ始められないことがある
  let requested: number | null = null;
  let pianoReady = false;
  const pianoLoaded = Tone.loaded().then(
    () => (pianoReady = true),
    (e) => {
      console.warn(e); // 読めなかった録音があっても、読めた録音で鳴らす（近い録音の速さを変えて作る）
      pianoReady = true;
    },
  );

  // fresh: 新しい演奏として始める（種を固定していなければ、新しい種を引く）。楽章を選び直したときは、今の種のまま
  function request(i: number, fresh = false) {
    if (fresh && !fixedSeed()) seed = newSeed();
    requested = i;
    movementEl.value = String(i);
    void page.ensureStarted();
    document.dispatchEvent(new Event("performance-start")); // バーが隠れるまでの時間を数え始める
  }
  // 始める前は選ぶだけ。鳴っている（または頼まれている）ときは、選んだところから鳴らし直す
  const active = () => run !== null || requested !== null || nextAt !== Infinity;
  const playing = () => active() || ended;

  // 再生: 止まっていれば、選んでいる楽章から新しい演奏として始める。終わったあとは I から
  function play() {
    if (run) return;
    if (ended) request(0, true);
    else if (requested === null && nextAt === Infinity) request(Number(movementEl.value), true);
    else void page.ensureStarted(); // 頼んであるが、まだ音を出せていない
  }

  // 停止: 楽章のあいだの沈黙や、頼んである楽章も取りやめる。評価のボタンは残す（止めたあとも、その楽章を評価できる）
  function stop() {
    if (run && listening) listening.stoppedAt = Tone.now();
    run?.stop();
    run = null;
    releaseAll();
    // 楽章のあいだの沈黙で止めたときは、再生で次の楽章から始める。ソナタが終わったあとに止めたときは I から
    if (nextAt !== Infinity) movementEl.value = String(nextIndex);
    else if (ended) movementEl.value = "0";
    requested = null;
    nextAt = Infinity;
    ended = false;
    markComposers();
  }

  // 次に鳴らす作曲家。シャッフルでは、混ぜた順に全員を 1 回ずつ鳴らしてから混ぜ直す（今の作曲家がすぐには続かないようにする）
  let shuffled: Sonata[] = [];
  function nextSonata(): Sonata {
    if (mode !== "shuffle") return SONATAS[(SONATAS.indexOf(sonata) + 1) % SONATAS.length];
    shuffled = shuffled.filter((s) => s !== sonata);
    if (shuffled.length === 0) {
      shuffled = SONATAS.filter((s) => s !== sonata);
      if (shuffled.length === 0) return sonata; // 1 つしかないときは、同じものを鳴らし続ける
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
    }
    return shuffled.pop()!;
  }

  // ずっと再生・シャッフル再生: 押すと入り、もう一度押すと切れる（どちらか一方だけ）。
  // 止まっているときに入れると、すぐ鳴らし始める（シャッフルと、ソナタが終わったあとは、次の作曲家の I から）
  function setMode(next: PlayMode) {
    mode = mode === next ? "once" : next;
    showMode();
    if (mode === "once" || active()) return;
    if (mode === "shuffle" || ended) {
      switchSonata(nextSonata());
      request(0, true);
    } else play();
  }
  function showMode() {
    repeatEl.setAttribute("aria-pressed", String(mode === "repeat"));
    shuffleEl.setAttribute("aria-pressed", String(mode === "shuffle"));
  }
  showMode();
  // ?shuffle で開いたときは、最初の作曲家も混ぜて選ぶ
  if (mode === "shuffle") switchSonata(SONATAS[Math.floor(Math.random() * SONATAS.length)]);

  // 作曲家を移す（音階と主音、調律・プリペアド・ピアノも、その作曲家に合わせる）
  function switchSonata(next: Sonata) {
    sonata = next;
    movementEl.value = "0";
    fillSelects();
    page.refreshScale();
    applySound();
    showKey();
  }

  // 旋法と主音を選べる作品（Duo）: 設定の #key-mode と #key-root で選ぶ。選んだ値はこのブラウザに作品ごとに覚えておく。
  // 鳴っているときに変えると、今の楽章を頭から鳴らし直す（楽章の途中で音の並びが変わると、和音が崩れるので）
  const keyModeEl = document.querySelector<HTMLSelectElement>("#key-mode");
  const keyRootEl = document.querySelector<HTMLSelectElement>("#key-root");
  const keyStore = (s: Sonata) => `key:${config.page}:${s.id}`;
  const defaults = new Map(SONATAS.map((s) => [s.id, { scale: s.scale, root: s.root }]));
  for (const s of SONATAS) {
    if (!s.modes) continue;
    try {
      const saved = JSON.parse(localStorage.getItem(keyStore(s)) ?? "null") as { mode: string; root: string } | null;
      const scale = s.modes.find((m) => m.id === saved?.mode);
      if (scale && ROOTS.includes(saved!.root)) Object.assign(s, { scale, root: saved!.root });
    } catch {
      // 覚えていなければ、作品の初めの値のまま
    }
  }
  function showKey() {
    if (!keyModeEl || !keyRootEl) return;
    const modes = sonata.modes ?? [];
    keyModeEl.closest("label")!.hidden = modes.length === 0;
    keyRootEl.closest("label")!.hidden = modes.length === 0;
    keyModeEl.replaceChildren(...modes.map((m) => new Option(t(m.name), m.id)));
    keyRootEl.replaceChildren(...ROOTS.map((r) => new Option(r.replace("#", "♯"), r)));
    keyModeEl.value = sonata.scale.id;
    keyRootEl.value = sonata.root;
  }
  const chooseKey = () => {
    const scale = sonata.modes?.find((m) => m.id === keyModeEl!.value);
    if (!scale) return;
    Object.assign(sonata, { scale, root: keyRootEl!.value });
    const original = defaults.get(sonata.id)!;
    try {
      if (scale === original.scale && sonata.root === original.root) localStorage.removeItem(keyStore(sonata));
      else localStorage.setItem(keyStore(sonata), JSON.stringify({ mode: scale.id, root: sonata.root }));
    } catch {
      // 覚えられなくても、このページのあいだは効く
    }
    page.refreshScale();
    if (run !== null) request(index);
  };
  keyModeEl?.addEventListener("change", chooseKey);
  keyRootEl?.addEventListener("change", chooseKey);
  onLangChange(showKey);
  page.refreshScale();
  showKey();

  // 作曲家のパネル: バーの作曲家のボタンで、バーの下に開く。作曲家ごとに名前と 3 つの楽章を並べ、
  // 名前を押すとその作曲家の I から、楽章を押すとその楽章から鳴らす。Esc や、パネルの外を押すと閉じる
  function fillComposers() {
    composersEl.replaceChildren(
      ...SONATAS.map((s) => {
        const card = document.createElement("div");
        card.className = "composer-card";
        card.dataset.sonata = s.id;
        const name = document.createElement("button");
        name.type = "button";
        name.className = "composer-name";
        const initials = document.createElement("span");
        initials.className = "composer-initials";
        initials.textContent = s.initials;
        // 名前を目立たせ、「の手法による」「after」は小さく添える（credit のある作品は、一覧では名前だけ。「二人のギタリスト」）
        const label = document.createElement("span");
        const after = document.createElement("span");
        after.className = "composer-after";
        if (s.credit) {
          label.append(t(s.composer));
        } else if (getLang() === "ja") {
          after.textContent = "の手法による";
          label.append(t(s.composer), after);
        } else {
          after.textContent = "after ";
          label.append(after, t(s.composer));
        }
        name.append(label, initials);
        name.addEventListener("click", () => choose(s, 0));
        const list = document.createElement("ol");
        list.append(
          ...s.movements.map((m, i) => {
            const item = document.createElement("li");
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = t(m.title);
            button.dataset.movement = String(i);
            button.addEventListener("click", () => choose(s, i));
            item.append(button);
            return item;
          }),
        );
        card.append(name, list);
        return card;
      }),
    );
    markComposers();
  }
  // 今の作曲家と、鳴っている楽章に印を付ける。パネルを開いたまま楽章が移っても付け直す
  function markComposers() {
    const markCurrent = (el: Element, on: boolean) => (on ? el.setAttribute("aria-current", "true") : el.removeAttribute("aria-current"));
    for (const card of composersEl.querySelectorAll<HTMLElement>(".composer-card")) {
      const current = card.dataset.sonata === sonata.id;
      markCurrent(card, current);
      for (const b of card.querySelectorAll<HTMLElement>("[data-movement]")) markCurrent(b, current && run !== null && Number(b.dataset.movement) === index);
    }
  }
  // パネルはバーのすぐ下に開く（スマホでバーが折り返すと高さが変わるので、開くときと画面の大きさが変わったときに合わせる）。
  // 高さは、バーの下から画面の下までに収め、それでも入りきらないときだけ縦にスクロールする
  const PANEL_BOTTOM_GAP = 12;
  const placeComposers = () => {
    const top = document.querySelector(".bar")!.getBoundingClientRect().bottom + 4;
    composersEl.style.top = `${top}px`;
    composersEl.style.maxHeight = `${window.innerHeight - top - PANEL_BOTTOM_GAP}px`;
  };
  window.addEventListener("resize", () => {
    if (!composersEl.hidden) placeComposers();
  });
  const setComposersOpen = (open: boolean) => {
    if (open) {
      fillComposers();
      placeComposers();
    }
    composersEl.hidden = !open;
    composerEl.setAttribute("aria-expanded", String(open));
  };
  // 選んだら鳴らす（まだ始めていなければ、ここから始める）。作曲家が変わるときは新しい演奏として種を引き直す
  function choose(next: Sonata, i: number) {
    setComposersOpen(false);
    const changed = next !== sonata;
    if (changed) switchSonata(next);
    request(i, changed || !active());
  }
  composerEl.addEventListener("click", () => setComposersOpen(composersEl.hidden !== false));
  // 閉じるためのクリックは、キャンバスに届けない（演奏が始まったり、音が加わったりしないように）
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (composersEl.hidden || composersEl.contains(e.target as Node) || composerEl.contains(e.target as Node)) return;
      setComposersOpen(false);
      if (e.target === canvas) e.stopPropagation();
    },
    true,
  );
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") setComposersOpen(false);
  });
  movementEl.addEventListener("change", () => {
    if (playing()) request(Number(movementEl.value));
  });
  playEl.addEventListener("click", play);
  stopEl.addEventListener("click", stop);
  repeatEl.addEventListener("click", () => setMode("repeat"));
  shuffleEl.addEventListener("click", () => setMode("shuffle"));
  restartEl.addEventListener("click", () => {
    if (playing()) request(0, true);
    else movementEl.value = "0";
  });

  // 楽章の始まり・終わりと、次の楽章への移り。requestAnimationFrame は画面が隠れていると止まるので、音の時計で見張る
  page.transport.scheduleRepeat(() => {
    if (requested !== null && page.started() && pianoReady) {
      const i = requested;
      requested = null;
      startMovement(i);
      return;
    }
    if (run?.finished()) {
      run.stop();
      run = null;
      if (listening) listening.finishedAt = Tone.now();
      markComposers();
      if (index < sonata.movements.length - 1) {
        nextIndex = index + 1;
        nextAt = Tone.now() + GAP_BETWEEN;
      } else if (mode !== "once") {
        // 次の作曲家へ。沈黙のあいだ、右下には次に鳴るソナタの I を出しておく
        switchSonata(nextSonata());
        if (!fixedSeed()) seed = newSeed();
        index = 0;
        nextIndex = 0;
        nextAt = Tone.now() + GAP_BETWEEN_SONATAS;
      } else ended = true;
    }
    if (!run && requested === null && Tone.now() >= nextAt) startMovement(nextIndex);
  }, 0.25);

  // --- 画面 ---

  let width = 0;
  let height = 0;
  const g = setupCanvas(canvas, (w, h) => {
    width = w;
    height = h;
  });

  const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

  // 左下の天気・変化の表示（HTML）。スマホの縦向きでは右下まで届くので、重なるときは右下の表示をその上に上げる
  const statusSpans = [...document.querySelectorAll<HTMLElement>(".status-line > span")];
  // 右下の表示の左端（left）より右まで届いている左下の表示の、いちばん上の位置。届いていなければ画面の下の端
  function freeBottom(left: number): number {
    let bottom = height;
    for (const span of statusSpans) {
      if (!span.textContent) continue;
      const r = span.getBoundingClientRect();
      if (r.right > left - 8) bottom = Math.min(bottom, r.top + 16);
    }
    return bottom;
  }

  // 楽章が描く範囲（曲の音域の分）。画面は、その上下に音域を広げてある（viewRange）。大譜表を描かない楽章は、画面全体に描く
  function musicArea() {
    if (sonata.movements[index].noStaff) return { top: 0, height };
    const range = viewRange(page.pitches());
    const band = height / range.pitches.length;
    return { top: range.above * band, height: page.pitches().length * band };
  }

  // 毎回、薄く塗り重ねて残像を残す。大譜表が変わったとき（主音・音階・音域・画面の大きさ、大譜表を描かない楽章との行き来）は、いったん全部塗りつぶす
  // （薄い塗り重ねでは、明るかった所がわずかに残り、前の記号の跡が見えてしまう）
  let staffKey = "";
  function draw() {
    const staff = !sonata.movements[index].noStaff;
    const key = `${width}x${height}:${staff ? page.pitches().map((p) => p.label).join() : "-"}`;
    g.fillStyle = key === staffKey ? "rgba(27, 29, 35, 0.35)" : "rgb(27, 29, 35)";
    staffKey = key;
    g.fillRect(0, 0, width, height);
    const music = musicArea();
    if (staff) drawStaff(g, width, height, viewRange(page.pitches()).pitches);
    g.save();
    g.translate(0, music.top);
    run?.draw(g, width, music.height);
    g.restore();
    drawTitle();

    // 右下: 作曲家・楽章・経過時間と、その下に今の演奏の種を作品番号（Op.）として出す（設定に入れると、同じ演奏をもう一度聴ける）
    const movement = sonata.movements[index];
    const status = requested !== null
      ? t({ ja: "準備中…", en: "Getting ready…" })
      : ended
      ? RECORD
        ? "Fine"
        : t({ ja: "終わり — クリックでもう一度", en: "Fine — click to play again" })
      : run
        ? `${clock(Tone.now() - startedAt)} / ${clock(movement.duration)}`
        : "";
    g.textAlign = "right";
    g.font = "13px system-ui, sans-serif";
    // 1 行に収まらない狭い画面（スマホ）では、作曲家を 1 段上に分ける
    const after = afterComposer(sonata);
    const line = `${after}  ${t(movement.title)}  ${status}`;
    const lines = g.measureText(line).width <= width - 48 ? [line] : [after, `${t(movement.title)}  ${status}`];
    const seedText = run || ended ? `Op. ${seed} in ${keyName(sonata)}` : "";
    const lineWidth = Math.max(...lines.map((l) => g.measureText(l).width));
    g.font = "11px system-ui, sans-serif";
    const widest = Math.max(lineWidth, g.measureText(seedText).width);
    g.font = "13px system-ui, sans-serif";
    const bottom = freeBottom(width - 24 - widest);
    g.fillStyle = "rgba(255, 255, 255, 0.55)";
    lines.forEach((l, i) => g.fillText(l, width - 24, bottom - 40 - 18 * (lines.length - 1 - i)));
    if (seedText) {
      g.font = "11px system-ui, sans-serif";
      g.fillStyle = "rgba(255, 255, 255, 0.35)";
      g.fillText(seedText, width - 24, bottom - 22);
    }
  }

  // 楽章の始めに、楽譜の表題のように曲名を五線の上の中央に出す（英語だけ）。流れてきた音がそこまで来たら、音に押されて左へ動き、
  // 音部記号と調号のところで消える。音が流れない楽章では、しばらくして消える
  const TITLE_GAP = 16; // 曲名と、押してくる音のあいだ（px）
  function drawTitle() {
    if (!run) return;
    const movement = sonata.movements[index];
    const age = Tone.now() - startedAt;
    const top = movement.noStaff ? 120 : staffTop();
    const k = Math.min(Math.max((top - 60) / 110, 0.6), 1); // 五線の上が狭い画面（スマホの横向き）では小さく
    const lines = [
      { text: config.title(keyName(sonata)), font: `${22 * k}px Georgia, "Times New Roman", serif`, height: 28 * k },
      { text: movement.title.en, font: `italic ${15 * k}px Georgia, "Times New Roman", serif`, height: 20 * k },
      { text: `${sonata.credit?.en ?? `after ${sonata.composer.en}`} · Op. ${seed}`, font: `${12 * k}px Georgia, "Times New Roman", serif`, height: 16 * k },
    ];
    const half = Math.max(...lines.map((l) => ((g.font = l.font), g.measureText(l.text).width))) / 2;
    let centre = width / 2;
    let alpha = Math.min(age / 1, 1);
    const pushed = flowXOf(startedAt);
    if (pushed === null) alpha *= Math.min(Math.max((10 - age) / 2, 0), 1);
    else {
      centre = Math.min(centre, pushed - TITLE_GAP - half);
      alpha *= Math.min(Math.max((centre - half - musicFrom()) / 60, 0), 1);
    }
    if (alpha <= 0) return;
    g.textAlign = "center";
    g.fillStyle = `rgba(255, 255, 255, ${0.6 * alpha})`;
    let y = top - 18 * k - lines.reduce((sum, l) => sum + l.height, 0);
    for (const l of lines) {
      y += l.height;
      g.font = l.font;
      g.fillText(l.text, centre, y);
    }
  }

  // 作品番号に添える調。旋法の名前で書き、エオリアンは minor、長音階は major と書く。半音階は主音だけ（言語によらず英語）
  const MODE_NAMES: Record<string, string> = {
    major: "major",
    aeolian: "minor",
    dorian: "Dorian",
    mixolydian: "Mixolydian",
    "major-pentatonic": "major pentatonic",
    "messiaen-mode-2": "(Mode 2)",
    lydian: "Lydian",
    phrygian: "Phrygian",
    yaman: "Yaman",
    bhairav: "Bhairav",
    bhairavi: "Bhairavi",
    todi: "Todi",
  };
  const keyName = (s: Sonata) => [s.root.replace("#", "♯"), MODE_NAMES[s.scale.id]].filter(Boolean).join(" ");

  function frame() {
    draw();
    // 鳴っているあいだは再生を、何もしていないときは停止を押せなくする
    playEl.disabled = run !== null || nextAt !== Infinity;
    stopEl.disabled = !playing();
    requestAnimationFrame(frame);
  }

  // 最初のクリックで、選んでいる楽章を頼む。終わったあとのクリックは、I から始め直す
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (run) {
      const r = run;
      // 広げた範囲のクリックは、曲の音域のいちばん上か下の音にする
      const music = musicArea();
      const y = Math.min(Math.max(e.clientY - music.top, 0), music.height - 1);
      keepRandom(() => r.pointer(e.clientX, y, music.height));
      if (listening) listening.clicks++;
      return;
    }
    play();
  });

  requestAnimationFrame(frame);
}
