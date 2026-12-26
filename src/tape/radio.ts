import * as Tone from "tone";
import { addWorkletModule, workletsAvailable } from "../audio";
import type { SpeechMessage } from "../broadcast/speech-processor";
import speechProcessorUrl from "../broadcast/speech-processor.ts?worker&url";
import { findStations as searchRadio, reportClick, type Station } from "../broadcast/stations";
import { RadioStream } from "../broadcast/stream";
import { onLangChange, tk } from "../i18n";

// Tape のラジオ。世界のインターネットラジオを、マイクと同じようにテープにだけ録る（main.ts から使う）

// ラジオの局の色。つながるたびに順番に変える。色相を 157.5° ずつ回すと、隣の局と大きく違い、16 色すべてが一度ずつ出る
export const STATION_COLORS = 16;

export type TapeRadio = ReturnType<typeof setupTapeRadio>;

export function setupTapeRadio(tape: {
  recordGate: Tone.InputNode; // テープに録る入口
  reverb: Tone.InputNode; // 録っている断片をそのまま鳴らすときの行き先
  loopSeconds: () => number; // 1 周の長さ (秒)
  recording: () => boolean; // 今、テープに録っているか
  ensureStarted: () => Promise<void>; // 音を出せる状態にする（「次の局」を押したとき）
}) {
  const { recordGate, reverb, loopSeconds, recording } = tape;

  const radioLevelEl = document.querySelector<HTMLInputElement>("#radio-level")!;
  const radioLevelValueEl = document.querySelector<HTMLOutputElement>("#radio-level-value")!;
  const radioNextEl = document.querySelector<HTMLButtonElement>("#radio-next")!;
  const radioStatusEl = document.querySelector<HTMLElement>("#radio-status")!;
  const radioSpeechEl = document.querySelector<HTMLInputElement>("#radio-speech")!;
  const radioSkipMusicEl = document.querySelector<HTMLInputElement>("#radio-skip-music")!;
  const radioSkipPoliticsEl = document.querySelector<HTMLInputElement>("#radio-skip-politics")!;
  const radioSkipReligionEl = document.querySelector<HTMLInputElement>("#radio-skip-religion")!;
  const radioFragmentsEl = document.querySelector<HTMLInputElement>("#radio-fragments")!;
  const radioFragmentLengthEl = document.querySelector<HTMLInputElement>("#radio-fragment-length")!;
  const radioFragmentLengthValueEl = document.querySelector<HTMLOutputElement>("#radio-fragment-length-value")!;
  const radioFragmentGapEl = document.querySelector<HTMLInputElement>("#radio-fragment-gap")!;
  const radioFragmentGapValueEl = document.querySelector<HTMLOutputElement>("#radio-fragment-gap-value")!;

  // 世界のインターネットラジオ（Radio Browser に登録された局）を、マイクと同じようにテープにだけ録る
  // （ジョン・ケージ『Imaginary Landscape No. 4』、イーノとバーン『My Life in the Bush of Ghosts』）。
  // 局はランダムに選び、ブラウザから音を取り出せない局（CORS で許されていない、https でない、HLS）は飛ばして次を試す。
  // 局を探している間は、ダイヤルを回すような雑音を鳴らす（これもテープに録る）。
  // 放送は鳴り続けるので、マイクと違って自動は休ませない。
  // 設定で、話の多い局（news / talk などのタグ）だけを選ぶ、政治色の強い局を除く、音楽ならほかの局へ、を選べる
  const RADIO_WAIT = 8000; // 1 局の音が出るまで待つ時間 (ミリ秒)
  const RADIO_TRIES = 12; // 1 回の選局で試す局の数
  // 音楽を見分けるため、放送を遅らせてからテープに送る。その音を含む判断が出そろってから録るかを決める
  const RADIO_DELAY = 4;
  const SPEECH_AVERAGE = 5; // 0.5 秒ごとに届く話し声らしさを、これだけ平均して使う
  const SPEECH_OPEN = 0.7; // 平均がこれを超えたら話し声として録り始め、
  const SPEECH_CLOSE = 0.4; // これを下回ったら音楽として、ほかの局へ（間の値では今の状態を保つ）
  const UNSURE_SWITCH = 20; // 話し声と分からないまま（無音や、どちらとも言えない音）これだけ過ぎたら、ほかの局へ (秒)
  // 断片で録る: 放送を流し続けて録るのでなく、短い断片を間を空けて録り、何個か録ったら局を変える。
  // 断片はテープのあちこちに散らばり、局も変わっていくので、同じ並びは二度と現れない
  const FRAGMENT_SPREAD = [0.5, 1.5]; // 断片の長さと間は、設定の値にこの範囲の倍率をかける
  // 断片の後の間は、録った断片の長さに、設定の「断片の間」（倍率）をかける
  const FRAGMENTS_PER_STATION = [1, 3]; // 1 局で録る断片の数（この範囲で選ぶ）
  const FRAGMENT_EDGE = 0.04; // 断片の頭と終わりのフェード (秒)
  const between = ([low, high]: number[]) => low + Math.random() * (high - low);

  const radioIn = new Tone.Gain(Number(radioLevelEl.value) / 100);
  const radioDelay = new Tone.Delay(RADIO_DELAY, RADIO_DELAY);
  const musicGate = new Tone.Gain(1); // 音楽の間は閉じる
  const fragmentGate = new Tone.Gain(radioFragmentsEl.checked ? 0 : 1); // 断片で録るとき、断片の間だけ開く
  radioDelay.chain(musicGate, fragmentGate, radioIn);
  const radioCompressor = new Tone.Compressor({ threshold: -24, ratio: 4 });
  const radioHighpass = new Tone.Filter({ type: "highpass", frequency: 120 });
  const radioMeter = new Tone.Meter({ normalRange: true, smoothing: 0.8 });
  radioIn.chain(radioCompressor, radioHighpass, recordGate);
  radioHighpass.connect(radioMeter);
  // 断片で録るとき、最初の断片がテープを 1 周して戻ってくるまでは、録っている断片をそのまま鳴らす
  // （1 周が長いと、ラジオを入れてから何も聞こえない時間が長くなるため）
  const radioMonitor = new Tone.Gain(0).connect(reverb);
  radioHighpass.connect(radioMonitor);
  let firstFragmentBack: number | null = null; // 最初に録った断片が再生ヘッドに届く時刻。まだ録っていなければ null

  // 選局の雑音。帯域を絞ったノイズの中心を、ダイヤルを回すように揺らす
  const tuneNoise = new Tone.Noise("pink");
  const tuneFilter = new Tone.Filter({ type: "bandpass", frequency: 1200, Q: 3 });
  const tuneSweep = new Tone.LFO({ frequency: 0.6, min: 300, max: 3000 });
  const tuneLevel = new Tone.Gain(0);
  tuneSweep.connect(tuneFilter.frequency);
  tuneNoise.chain(tuneFilter, tuneLevel, radioIn);
  // 断片で録るときは、選局の雑音は録らない（断片の間を空けておく）
  function showTuneNoise(on: boolean) {
    if (radioFragmentsEl.checked) on = false;
    if (on && tuneNoise.state !== "started") {
      tuneNoise.start();
      tuneSweep.start();
    }
    tuneLevel.gain.rampTo(on ? 0.3 : 0, on ? 0.1 : 0.4);
  }

  // 放送は fetch で受け取り、ページの中で音に戻す（<audio> では iPhone で Web Audio に取り出せないため。broadcast/stream.ts）
  const radioStream = new RadioStream();
  radioStream.output.connect(radioDelay);
  let radioOn = false;
  let radioSearching = false;
  let radioQueue: Station[] = [];
  let tuning = 0; // 選局の番号。新しく選局を始めたら、前の選局は途中でやめる
  let radioStatus: string | null = null; // 表示している文言のキー（局の名前を出しているときは null）

  function showRadioStatus(key: string | null, station?: Station) {
    radioStatus = key;
    const name = station ? `📻 ${station.name.trim()} · ${station.countrycode}` : "";
    radioStatusEl.textContent = [name, key ? tk(key) : ""].filter(Boolean).join(" · ");
  }
  onLangChange(() => {
    if (radioStatus) showRadioStatus(radioStatus, radioStation ?? undefined);
  });

  const findStations = () =>
    searchRadio({
      kind: radioSpeechEl.checked ? "talk" : "all",
      skipPolitics: radioSkipPoliticsEl.checked,
      skipReligion: radioSkipReligionEl.checked,
    });

  // 音楽を見分ける。放送を受けたらすぐ（遅らせる前の音で）判断する
  let radioStation: Station | null = null;
  let stationCount = 0; // つながった局の数（色を順番に変えるため）
  let radioColor = 0; // 今の局の色の番号
  let stationSince = 0; // 今の局につながった時刻 (AudioContext の秒)
  let hearingSpeech = false; // 今、話し声として録っているか
  let unsureSince: number | null = null; // 話し声と分からないまま待ち始めた時刻
  let speechHistory: number[] = []; // 最近の話し声らしさ
  const speechNode = addWorkletModule(speechProcessorUrl).then(() => {
    const node = Tone.getContext().createAudioWorkletNode("speech-detector", {
      channelCount: 1,
      channelCountMode: "explicit",
      numberOfOutputs: 0,
    });
    node.port.onmessage = (e: MessageEvent<SpeechMessage>) => hearSpeech(e.data.speech);
    Tone.connect(radioStream.output, node);
    return node;
  });
  speechNode.catch(() => {});
  // 聞き分けられないときは、「音楽ならほかの局へ」を使えなくする（オンのままだと、話し声と分からないので何も録らない）
  if (!workletsAvailable()) {
    radioSkipMusicEl.checked = false;
    radioSkipMusicEl.disabled = true;
  }

  function hearSpeech(speech: number | null) {
    if (!radioOn || radioSearching) return;
    if (!radioSkipMusicEl.checked) return;
    if (speech !== null) {
      speechHistory.push(speech);
      if (speechHistory.length > SPEECH_AVERAGE) speechHistory.shift();
      const average = speechHistory.reduce((sum, a) => sum + a, 0) / speechHistory.length;
      // 音楽と分かったら、すぐほかの局を探す（遅らせている分の音楽は録らない）
      if (speechHistory.length >= SPEECH_AVERAGE && average < SPEECH_CLOSE) {
        void tune("radioStatus.skipMusic");
        return;
      }
      if (!hearingSpeech && average > SPEECH_OPEN) hearingSpeech = true;
    }
    applyMusicGate();
    const now = performance.now() / 1000;
    if (!hearingSpeech) {
      unsureSince ??= now;
      if (now - unsureSince > UNSURE_SWITCH) void tune();
    } else unsureSince = null;
  }

  // 音楽ならほかの局へ、の設定では、話し声と分かるまで録らずに聞き分ける
  const musicOpen = () => !radioSkipMusicEl.checked || (hearingSpeech && !radioSearching);
  function applyMusicGate() {
    musicGate.gain.setTargetAtTime(musicOpen() ? 1 : 0, Tone.now(), 0.05);
    showStationStatus();
  }

  // 局が鳴っているときの表示。聞き分けている間、断片を録っている間はそう出す
  function showStationStatus() {
    if (!radioStation || radioSearching) return;
    const key = !musicOpen() ? "radioStatus.listening" : fragmentRecording ? "radioStatus.fragment" : null;
    showRadioStatus(key, radioStation);
  }

  // 断片で録る
  let fragmentTimer: ReturnType<typeof setTimeout> | null = null;
  let fragmentRecording = false;
  let fragmentsLeft = 0; // この局で、あと何個録るか

  function waitFragment(seconds: number) {
    if (fragmentTimer) clearTimeout(fragmentTimer);
    fragmentTimer = setTimeout(recordFragment, seconds * 1000);
  }

  function recordFragment() {
    fragmentTimer = null;
    if (!radioOn || !radioFragmentsEl.checked) return;
    // 局を探している間や、話し声と分かるまで、遅らせている分の音がこの局になるまでは待つ
    if (radioSearching || !radioStation || !musicOpen() || Tone.now() - stationSince < RADIO_DELAY) {
      waitFragment(0.5);
      return;
    }
    const length = Number(radioFragmentLengthEl.value) * between(FRAGMENT_SPREAD);
    const now = Tone.now();
    fragmentGate.gain.cancelScheduledValues(now).setValueAtTime(0, now).linearRampToValueAtTime(1, now + FRAGMENT_EDGE);
    fragmentGate.gain.setValueAtTime(1, now + length - FRAGMENT_EDGE).linearRampToValueAtTime(0, now + length);
    // テープからまだ断片が聞こえてこないうちは、録っている断片をそのまま鳴らす（断片の頭と終わりのフェードは fragmentGate が付ける）
    if (firstFragmentBack === null || now < firstFragmentBack) {
      radioMonitor.gain.cancelScheduledValues(now).setValueAtTime(1, now).setValueAtTime(0, now + length + 0.05);
    }
    if (firstFragmentBack === null && recording()) firstFragmentBack = now + loopSeconds();
    fragmentRecording = true;
    showStationStatus();
    fragmentTimer = setTimeout(() => {
      fragmentTimer = null;
      fragmentRecording = false;
      showStationStatus();
      if (!radioOn || !radioFragmentsEl.checked) return;
      if (--fragmentsLeft <= 0) void tune();
      waitFragment(length * Number(radioFragmentGapEl.value) * between(FRAGMENT_SPREAD));
    }, length * 1000);
  }

  function stopFragments() {
    if (fragmentTimer) clearTimeout(fragmentTimer);
    fragmentTimer = null;
    fragmentRecording = false;
    const now = Tone.now();
    radioMonitor.gain.cancelScheduledValues(now).setTargetAtTime(0, now, 0.02);
    fragmentGate.gain.cancelScheduledValues(now).setTargetAtTime(radioFragmentsEl.checked ? 0 : 1, now, 0.02);
  }

  // 局の音が出始めたら true、出せなかったら（CORS で断られた、形式が違う、時間切れなど）false。
  // 放送が途切れたら、別の局を探す
  function playStation(station: Station): Promise<boolean> {
    return radioStream.play(station.url_resolved, RADIO_WAIT, () => {
      if (radioOn && !radioSearching) void tune();
    });
  }

  async function tune(searchingStatus = "radioStatus.searching") {
    const id = ++tuning;
    radioOn = true;
    radioSearching = true;
    hearingSpeech = false;
    applyMusicGate(); // 遅らせている前の局の音を、聞き分けないまま録らない
    radioStation = null;
    showRadioStatus(searchingStatus);
    showTuneNoise(true);
    for (let tries = 0; tries < RADIO_TRIES; tries++) {
      if (radioQueue.length === 0) {
        try {
          radioQueue = await findStations();
        } catch (e) {
          console.warn(e);
          break;
        }
        if (id !== tuning) return;
        if (radioQueue.length === 0) break;
      }
      const station = radioQueue.shift()!;
      const ok = await playStation(station);
      if (id !== tuning) return;
      if (!ok) continue;
      radioSearching = false;
      showTuneNoise(false);
      radioStation = station;
      radioColor = stationCount++ % STATION_COLORS;
      stationSince = Tone.now();
      unsureSince = null;
      speechHistory = [];
      fragmentsLeft = Math.round(between([FRAGMENTS_PER_STATION[0] - 0.49, FRAGMENTS_PER_STATION[1] + 0.49]));
      if (radioFragmentsEl.checked && !fragmentTimer) waitFragment(0.5);
      speechNode.then((node) => node.port.postMessage("reset"), () => {});
      applyMusicGate();
      reportClick(station);
      return;
    }
    if (id !== tuning) return;
    stopRadio();
    showRadioStatus("radioStatus.failed");
  }

  function stopRadio() {
    tuning++;
    radioOn = false;
    radioSearching = false;
    radioStream.stop();
    showTuneNoise(false);
    stopFragments();
    radioStation = null;
    showRadioStatus(null);
  }

  radioNextEl.addEventListener("click", async () => {
    await tape.ensureStarted();
    void tune();
  });

  const showRadioLevel = () => (radioLevelValueEl.value = `${radioLevelEl.value}%`);
  radioLevelEl.addEventListener("input", () => {
    showRadioLevel();
    radioIn.gain.rampTo(Number(radioLevelEl.value) / 100, 0.05);
  });
  showRadioLevel();
  // 局の選び方を変えたら、次の選局から新しい条件で探す
  for (const el of [radioSpeechEl, radioSkipPoliticsEl, radioSkipReligionEl]) el.addEventListener("change", () => (radioQueue = []));
  radioFragmentsEl.addEventListener("change", () => {
    stopFragments();
    if (radioOn && radioSearching) showTuneNoise(true);
    if (radioOn && radioFragmentsEl.checked) waitFragment(0.5);
    showStationStatus();
  });
  const showFragmentLength = () => (radioFragmentLengthValueEl.value = `${radioFragmentLengthEl.value} s`);
  radioFragmentLengthEl.addEventListener("input", showFragmentLength);
  showFragmentLength();
  const showFragmentGap = () => (radioFragmentGapValueEl.value = `×${radioFragmentGapEl.value}`);
  radioFragmentGapEl.addEventListener("input", showFragmentGap);
  showFragmentGap();
  radioSkipMusicEl.addEventListener("change", () => {
    unsureSince = null;
    speechHistory = [];
    if (radioOn && !radioSearching) applyMusicGate();
  });

  return {
    on: () => radioOn,
    // 局を探す（オフならオンにする）。「次の局」と同じ
    tune: () => void tune(),
    stop: stopRadio,
    // ■ で一時停止したとき。受信を止める（再開したら tune で探し直す。止めたまま受け取ると、届いた放送がたまって遅れて鳴る）
    pause: () => {
      if (!radioOn) return;
      tuning++;
      radioStream.stop();
      stopFragments();
    },
    // テープを消したとき。次の断片は、また録りながらそのまま鳴らす
    clearedTape: () => (firstFragmentBack = null),
    meter: radioMeter,
    // 今の局の色の番号。局を探している間は null
    stationColor: () => (radioStation ? radioColor : null),
  };
}
