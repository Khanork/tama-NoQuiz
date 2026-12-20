/**
 * TTS Engine abstraction layer.
 * All conversation/UI code imports from here — never directly from engine files.
 */

import { voicevoxEngine } from "./tts-voicevox";
import { sbv2Engine } from "./tts-sbv2";
import { splitSentencesForTTS } from "@/lib/sentence-stream";
import { isAbortError } from "@/services/sse-parser";

// ── Types ──────────────────────────────────────────────

export type TTSEngineType = "voicevox" | "sbv2";

export interface TTSSpeaker {
  name: string;
  id: string;
  styles: { name: string; id: string }[];
}

export interface TTSEngine {
  readonly name: string;
  readonly type: TTSEngineType;
  checkStatus(): Promise<boolean>;
  getSpeakers(): Promise<TTSSpeaker[]>;
  getSpeakerPolicy?(speakerId: string): Promise<string | null>;
  warmupVoice?(voiceId: string): Promise<void>;
  synthesize(
    text: string,
    voiceId?: string,
    options?: TTSynthesisOptions
  ): Promise<ArrayBuffer>;
}

export const TTS_SYNTHESIS_CONCURRENCY = 2;
export const VOICEVOX_CPU_SYNTHESIS_CONCURRENCY = 1;

/**
 * Default concurrent synthesis requests per TTS engine.
 * VOICEVOX CPU runs best at 1 in-flight synthesis request to avoid thread-pool
 * contention across physical cores and wasted background CPU work on barge-in.
 */
export function getDefaultSynthesisConcurrency(engineType: TTSEngineType): number {
  return engineType === "voicevox"
    ? VOICEVOX_CPU_SYNTHESIS_CONCURRENCY
    : TTS_SYNTHESIS_CONCURRENCY;
}

export interface TTSynthesisOptions {
  speechRate?: number;
  pitchScale?: number;
  intonationScale?: number;
  signal?: AbortSignal;
}

export interface SpeakOptions {
  voiceId?: string;
  speechRate?: number;
  pitchScale?: number;
  intonationScale?: number;
  useVoiceTuning?: boolean;
  onAmplitude?: (amplitude: number) => void;
  amplitudeSampleRate?: number;
  signal?: AbortSignal;
  maxConcurrency?: number;
  onFirstAudioStart?: () => void;
}

export interface StreamingSpeaker {
  enqueue(sentence: string): void;
  finish(): Promise<void>;
  abort(): void;
  readonly hasStartedSpeaking: boolean;
}

interface PlayAudioOptions {
  onAmplitude?: (amplitude: number) => void;
  amplitudeSampleRate?: number;
  interruptionToken?: number;
}

export interface VoiceOption {
  id: string;
  name: string;
  speakerId: string;
  speakerName: string;
  styleName: string;
}

const SPEAKER_ENGLISH_NAMES: Record<string, string> = {
  "四国めたん": "Shikoku Metan",
  "ずんだもん": "Zundamon",
  "春日部つむぎ": "Kasukabe Tsumugi",
  "雨晴はう": "Amehare Hau",
  "波音リツ": "Namine Ritsu",
  "玄野武宏": "Kurono Takehiro",
  "白上虎太郎": "Shirakami Kotaro",
  "青山龍星": "Aoyama Ryusei",
  "冥鳴ひまり": "Meimei Himari",
  "九州そら": "Kyushu Sora",
  "もち子さん": "Mochiko-san",
  "剣崎雌雄": "Kenzaki Mesuo",
  "WhiteCUL": "WhiteCUL",
  "後鬼": "Goki",
  "No.7": "No.7",
  "ちび式じい": "Chibishiki Jii",
  "櫻歌ミコ": "Ohka Miko",
  "小夜/SAYO": "Sayo",
  "ナースロボ＿タイプＴ": "Nurse Robot Type T",
  "†聖騎士 紅桜†": "Holy Knight Benisakura",
  "雀松朱司": "Suzumatsu Akashi",
  "麒ヶ島宗麟": "Kigashima Sourin",
  "猫使アル": "Nekotsukai Aru",
  "猫使ビィ": "Nekotsukai Bii",
  "琴詠ニア": "Kotoyomi Nia",
};

const STYLE_ENGLISH_NAMES: Record<string, string> = {
  "ノーマル": "Normal",
  "あまあま": "Sweet",
  "ツンツン": "Tsundere",
  "セクシー": "Sexy",
  "ささやき": "Whisper",
  "ヒソヒソ": "Hushed",
  "怒り": "Angry",
  "悲しみ": "Sad",
  "やさしい": "Gentle",
  "かなしい": "Sad",
  "びえーん": "Crying",
  "ヘロヘロ": "Exhausted",
  "なみだめ": "Teary",
};

export function getEnglishVoiceDisplayName(name: string): string {
  const match = name.match(/^(.*?)(?:\s*\((.*)\))?$/);
  if (!match) return name;

  const [, rawSpeaker, rawStyle] = match;
  const speaker = rawSpeaker.trim();
  const style = rawStyle?.trim();
  const englishSpeaker = SPEAKER_ENGLISH_NAMES[speaker] ?? speaker;

  if (!style) return englishSpeaker;

  const englishStyle = STYLE_ENGLISH_NAMES[style] ?? style;
  return `${englishSpeaker} (${englishStyle})`;
}

// ── Storage keys ───────────────────────────────────────

const STORAGE_KEY_ENGINE = "tama_tts_engine";
const STORAGE_KEY_VOICE = "tama_tts_voice_id";
const STORAGE_KEY_SBV2_URL = "tama_sbv2_url";
const STORAGE_KEY_SPEECH_RATE = "tama_tts_speech_rate";
const STORAGE_KEY_VOICEVOX_CPU_THREADS = "tama_voicevox_cpu_threads";
export const STORAGE_KEY_VOICEVOX_TUNING = "tama_voicevox_voice_tuning";

export interface VoicevoxVoiceTuning {
  pitchScale: number;
  intonationScale: number;
}

export const MIN_PITCH_SCALE = -0.15;
export const MAX_PITCH_SCALE = 0.15;
export const PITCH_SCALE_STEP = 0.01;
export const DEFAULT_PITCH_SCALE = 0;

export const MIN_INTONATION_SCALE = 0.5;
export const MAX_INTONATION_SCALE = 1.5;
export const INTONATION_SCALE_STEP = 0.05;
export const DEFAULT_INTONATION_SCALE = 1;

export const DEFAULT_VOICE_TUNING: VoicevoxVoiceTuning = {
  pitchScale: DEFAULT_PITCH_SCALE,
  intonationScale: DEFAULT_INTONATION_SCALE,
};

export function clampPitchScale(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_PITCH_SCALE;
  }
  const clamped = Math.min(MAX_PITCH_SCALE, Math.max(MIN_PITCH_SCALE, raw));
  const rounded = Math.round(clamped * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clampIntonationScale(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_INTONATION_SCALE;
  }
  const clamped = Math.min(MAX_INTONATION_SCALE, Math.max(MIN_INTONATION_SCALE, raw));
  return Math.round(clamped * 20) / 20;
}

export function sanitizeVoiceTuning(raw: unknown): VoicevoxVoiceTuning {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_VOICE_TUNING };
  }
  const record = raw as Record<string, unknown>;
  return {
    pitchScale: clampPitchScale(record.pitchScale),
    intonationScale: clampIntonationScale(record.intonationScale),
  };
}

function isDefaultVoiceTuning(tuning: VoicevoxVoiceTuning): boolean {
  return (
    tuning.pitchScale === DEFAULT_PITCH_SCALE &&
    tuning.intonationScale === DEFAULT_INTONATION_SCALE
  );
}

export function sanitizeVoiceTuningMap(raw: unknown): Record<string, VoicevoxVoiceTuning> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, VoicevoxVoiceTuning> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const sanitized = sanitizeVoiceTuning(value);
    if (!isDefaultVoiceTuning(sanitized)) {
      out[trimmedKey] = sanitized;
    }
  }
  return out;
}

export function getStoredVoiceTuningMap(): Record<string, VoicevoxVoiceTuning> {
  if (typeof localStorage === "undefined") return {};
  const raw = localStorage.getItem(STORAGE_KEY_VOICEVOX_TUNING);
  if (!raw) return {};
  try {
    return sanitizeVoiceTuningMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function getStoredVoiceTuning(voiceId?: string | null): VoicevoxVoiceTuning {
  const key = voiceId?.trim();
  if (!key) return { ...DEFAULT_VOICE_TUNING };
  const map = getStoredVoiceTuningMap();
  return map[key] ? { ...map[key] } : { ...DEFAULT_VOICE_TUNING };
}

function writeVoiceTuningMap(map: Record<string, VoicevoxVoiceTuning>): void {
  if (typeof localStorage === "undefined") return;
  if (Object.keys(map).length === 0) {
    localStorage.removeItem(STORAGE_KEY_VOICEVOX_TUNING);
  } else {
    localStorage.setItem(STORAGE_KEY_VOICEVOX_TUNING, JSON.stringify(map));
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("tts-voice-tuning-changed"));
  }
}

export function setStoredVoiceTuning(
  voiceId: string,
  tuning: Partial<VoicevoxVoiceTuning>
): VoicevoxVoiceTuning {
  const key = voiceId.trim();
  if (!key) return { ...DEFAULT_VOICE_TUNING };
  const current = getStoredVoiceTuning(key);
  const next: VoicevoxVoiceTuning = {
    pitchScale:
      tuning.pitchScale !== undefined ? clampPitchScale(tuning.pitchScale) : current.pitchScale,
    intonationScale:
      tuning.intonationScale !== undefined
        ? clampIntonationScale(tuning.intonationScale)
        : current.intonationScale,
  };
  const map = getStoredVoiceTuningMap();
  if (isDefaultVoiceTuning(next)) {
    delete map[key];
  } else {
    map[key] = next;
  }
  writeVoiceTuningMap(map);
  return next;
}

export function resetStoredVoiceTuning(voiceId: string): void {
  const key = voiceId.trim();
  if (!key) return;
  const map = getStoredVoiceTuningMap();
  if (key in map) {
    delete map[key];
    writeVoiceTuningMap(map);
  }
}

export function replaceStoredVoiceTuningMap(raw: unknown): Record<string, VoicevoxVoiceTuning> {
  const sanitized = sanitizeVoiceTuningMap(raw);
  writeVoiceTuningMap(sanitized);
  return sanitized;
}

export function clearStoredVoiceTuningMap(): void {
  if (typeof localStorage === "undefined") return;
  localStorage.removeItem(STORAGE_KEY_VOICEVOX_TUNING);
}

export const DEFAULT_VOICEVOX_SPEAKER_NAME = "琴詠ニア";
export const DEFAULT_VOICEVOX_STYLE_NAME = "ノーマル";

export const MIN_SPEECH_RATE = 0.5;
export const MAX_SPEECH_RATE = 2;
export const SPEECH_RATE_STEP = 0.1;
export const DEFAULT_SPEECH_RATE = 1;

export function clampSpeechRate(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_SPEECH_RATE;
  const clamped = Math.min(MAX_SPEECH_RATE, Math.max(MIN_SPEECH_RATE, rate));
  return Math.round(clamped * 10) / 10;
}

export function getStoredSpeechRate(): number {
  const stored = localStorage.getItem(STORAGE_KEY_SPEECH_RATE);
  return stored === null ? DEFAULT_SPEECH_RATE : clampSpeechRate(Number(stored));
}

export function setStoredSpeechRate(rate: number): number {
  const clamped = clampSpeechRate(rate);
  localStorage.setItem(STORAGE_KEY_SPEECH_RATE, String(clamped));
  window.dispatchEvent(new Event("tts-speech-rate-changed"));
  return clamped;
}

export function getStoredEngineType(): TTSEngineType {
  return (localStorage.getItem(STORAGE_KEY_ENGINE) as TTSEngineType) || "voicevox";
}

export function setStoredEngineType(type: TTSEngineType): void {
  localStorage.setItem(STORAGE_KEY_ENGINE, type);
  window.dispatchEvent(new Event("tts-engine-changed"));
}

export function getStoredVoiceId(): string | null {
  return localStorage.getItem(STORAGE_KEY_VOICE);
}

export function setStoredVoiceId(id: string): void {
  localStorage.setItem(STORAGE_KEY_VOICE, id);
}

export function clearStoredVoiceId(): void {
  localStorage.removeItem(STORAGE_KEY_VOICE);
}

export function getSBV2BaseUrl(): string {
  return localStorage.getItem(STORAGE_KEY_SBV2_URL) || "http://localhost:5001";
}

export function setSBV2BaseUrl(url: string): void {
  localStorage.setItem(STORAGE_KEY_SBV2_URL, url);
}

/**
 * Stored manual override for VOICEVOX `--cpu_num_threads`.
 * Returns `null` for Auto (physical CPU core count detected by the Rust backend).
 */
export function getStoredVoicevoxCpuThreads(): number | null {
  const raw = localStorage.getItem(STORAGE_KEY_VOICEVOX_CPU_THREADS);
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function setStoredVoicevoxCpuThreads(threads: number | null): void {
  if (threads === null || !Number.isInteger(threads) || threads < 1) {
    localStorage.removeItem(STORAGE_KEY_VOICEVOX_CPU_THREADS);
  } else {
    localStorage.setItem(STORAGE_KEY_VOICEVOX_CPU_THREADS, String(threads));
  }
}

export function clearStoredVoicevoxCpuThreads(): void {
  localStorage.removeItem(STORAGE_KEY_VOICEVOX_CPU_THREADS);
}

// ── Engine registry ────────────────────────────────────

const engines = new Map<TTSEngineType, TTSEngine>();

export function registerEngine(engine: TTSEngine): void {
  engines.set(engine.type, engine);
}

export function getEngine(type?: TTSEngineType): TTSEngine {
  const t = type ?? getStoredEngineType();
  const engine = engines.get(t);
  if (!engine) throw new Error(`TTS engine "${t}" not registered`);
  return engine;
}

// Auto-register built-in engines
registerEngine(voicevoxEngine);
registerEngine(sbv2Engine);

// Migrate legacy VOICEVOX speaker ID to new storage key
(function migrateLegacyVoiceId() {
  if (typeof localStorage === "undefined") return;
  const LEGACY_KEY = "tama_voicevox_speaker_id";
  const legacy = localStorage.getItem(LEGACY_KEY);
  if (legacy && !localStorage.getItem(STORAGE_KEY_VOICE)) {
    localStorage.setItem(STORAGE_KEY_VOICE, legacy);
  }
})();

// ── Shared audio playback (Web Audio API) ──────────────

let sharedAudioContext: AudioContext | null = null;
let currentSource: AudioBufferSourceNode | null = null;
let activeAbortController: AbortController | null = null;
let isCurrentlyPlaying = false;
let cancelledToken = 0;

function cancelActivePlayback(): number {
  cancelledToken += 1;

  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }

  if (currentSource && isCurrentlyPlaying) {
    try {
      currentSource.stop();
    } catch {
      // Source was already stopped.
    }
  }

  currentSource = null;
  isCurrentlyPlaying = false;
  return cancelledToken;
}

function getAudioContext(): AudioContext {
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioContext();
  }
  return sharedAudioContext;
}

export async function playAudio(
  audioData: ArrayBuffer,
  options?: PlayAudioOptions
): Promise<void> {
  if (options?.interruptionToken !== undefined && cancelledToken !== options.interruptionToken) {
    return;
  }

  const ctx = getAudioContext();
  if (ctx.state === "suspended") await ctx.resume();

  if (options?.interruptionToken !== undefined && cancelledToken !== options.interruptionToken) {
    return;
  }

  const audioBuffer = await ctx.decodeAudioData(audioData.slice(0));
  if (options?.interruptionToken !== undefined && cancelledToken !== options.interruptionToken) {
    return;
  }

  const source = ctx.createBufferSource();
  source.buffer = audioBuffer;

  currentSource = source;
  isCurrentlyPlaying = true;

  let analyser: AnalyserNode | null = null;
  let amplitudeInterval: ReturnType<typeof setInterval> | null = null;

  if (options?.onAmplitude) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.8;
    source.connect(analyser);
    analyser.connect(ctx.destination);

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    const rate = options.amplitudeSampleRate ?? 50;

    amplitudeInterval = setInterval(() => {
      if (analyser) {
        analyser.getByteFrequencyData(dataArray);
        const sum = dataArray.reduce((a, b) => a + b, 0);
        const normalized = Math.min(sum / dataArray.length / 128, 1);
        options.onAmplitude!(normalized);
      }
    }, rate);
  } else {
    source.connect(ctx.destination);
  }

  return new Promise((resolve) => {
    source.onended = () => {
      if (amplitudeInterval) {
        clearInterval(amplitudeInterval);
        options?.onAmplitude?.(0);
      }
      if (currentSource === source) {
        currentSource = null;
        isCurrentlyPlaying = false;
      }
      resolve();
    };

    if (options?.interruptionToken !== undefined && cancelledToken !== options.interruptionToken) {
      if (amplitudeInterval) {
        clearInterval(amplitudeInterval);
        options?.onAmplitude?.(0);
      }
      if (currentSource === source) {
        currentSource = null;
        isCurrentlyPlaying = false;
      }
      resolve();
      return;
    }

    source.start();
  });
}

export function stopCurrentAudio(): void {
  cancelActivePlayback();
}

export function isPlaying(): boolean {
  return isCurrentlyPlaying;
}

// ── Text cleaning ────────────────────────────────────────

const EMOJI_RE =
  /\p{Emoji_Presentation}|\p{Extended_Pictographic}|\u200D|\uFE0F/gu;

const CJK_SPACE_RE =
  /([\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF])\s+([\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF])/g;

const JAPANESE_READING_ANNOTATION_RE =
  /([\p{Script=Han}々〆ヵヶ][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆ヵヶー]*)\s*[（(]([\p{Script=Hiragana}\p{Script=Katakana}ー・\s]+)[）)]/gu;

function stripSpacesBetweenJapanese(text: string): string {
  let prev = "";
  while (prev !== text) {
    prev = text;
    text = text.replace(CJK_SPACE_RE, "$1$2");
  }
  return text;
}

function stripEmoji(text: string): string {
  return text.replace(EMOJI_RE, "").replace(/\s{2,}/g, " ").trim();
}

/**
 * Remove inline kana readings from synthesized speech so a model response such
 * as "散歩（さんぽ）" is spoken once rather than as both the word and its reading.
 * The displayed and stored response remains untouched.
 */
export function stripJapaneseReadingAnnotations(text: string): string {
  return text.replace(JAPANESE_READING_ANNOTATION_RE, "$1");
}

function cleanTextForTTS(text: string): string {
  return stripSpacesBetweenJapanese(
    stripJapaneseReadingAnnotations(stripEmoji(text))
  ).trim();
}

// ── Public API (delegates to active engine) ────────────

/**
 * Best-effort background warmup for the selected voice (e.g., VOICEVOX
 * `/initialize_speaker` so the first spoken turn skips `.vvm` load latency).
 */
export function warmupTTSVoice(
  voiceId?: string,
  engineType?: TTSEngineType
): Promise<void> {
  const engine = getEngine(engineType);
  const targetVoiceId = voiceId ?? getStoredVoiceId();
  if (!targetVoiceId || !engine.warmupVoice) {
    return Promise.resolve();
  }
  return engine.warmupVoice(targetVoiceId).catch(() => {});
}

/**
 * Initialize TTS: check active engine, find stored voice or default.
 */
export async function initializeTTS(engineType?: TTSEngineType): Promise<{
  available: boolean;
  speakerId: string;
  speakerName: string;
}> {
  const engine = getEngine(engineType);

  const available = await engine.checkStatus();
  if (!available) {
    return { available: false, speakerId: "", speakerName: "Not available" };
  }

  const speakers = await engine.getSpeakers();
  const storedId = getStoredVoiceId();

  // Try to find stored voice
  if (storedId) {
    for (const speaker of speakers) {
      for (const style of speaker.styles) {
        if (style.id === storedId) {
          void warmupTTSVoice(storedId, engine.type);
          return {
            available: true,
            speakerId: storedId,
            speakerName: `${speaker.name} (${style.name})`,
          };
        }
      }
    }
  }

  // Prefer Tama's intended first-run VOICEVOX voice without replacing a
  // valid voice that the user has already selected.
  if (engine.type === "voicevox") {
    const defaultSpeaker = speakers.find(
      (speaker) => speaker.name === DEFAULT_VOICEVOX_SPEAKER_NAME
    );
    const defaultStyle = defaultSpeaker?.styles.find(
      (style) => style.name === DEFAULT_VOICEVOX_STYLE_NAME
    );

    if (defaultSpeaker && defaultStyle) {
      setStoredVoiceId(defaultStyle.id);
      void warmupTTSVoice(defaultStyle.id, engine.type);
      return {
        available: true,
        speakerId: defaultStyle.id,
        speakerName: `${defaultSpeaker.name} (${defaultStyle.name})`,
      };
    }
  }

  // Fall back to first available
  if (speakers.length > 0 && speakers[0].styles.length > 0) {
    const id = speakers[0].styles[0].id;
    setStoredVoiceId(id);
    void warmupTTSVoice(id, engine.type);
    return {
      available: true,
      speakerId: id,
      speakerName: `${speakers[0].name} (${speakers[0].styles[0].name})`,
    };
  }

  return { available: false, speakerId: "", speakerName: "No voices" };
}

/**
 * Create a streaming TTS playback session that accepts sentences incrementally
 * (e.g., from LLM SSE streaming), synthesizes with bounded concurrency
 * (1 for VOICEVOX CPU, 2 for other engines by default), plays back strictly in
 * FIFO order, and supports instant cancellation via AbortController or stopCurrentAudio().
 */
export function createStreamingSpeaker(options?: SpeakOptions): StreamingSpeaker {
  const engine = getEngine();
  const voiceId = options?.voiceId ?? getStoredVoiceId() ?? undefined;
  const speechRate = clampSpeechRate(options?.speechRate ?? getStoredSpeechRate());
  const useVoiceTuning = options?.useVoiceTuning !== false;
  const storedTuning =
    engine.type === "voicevox" && useVoiceTuning
      ? getStoredVoiceTuning(voiceId)
      : DEFAULT_VOICE_TUNING;
  const pitchScale =
    engine.type === "voicevox" && useVoiceTuning
      ? options?.pitchScale !== undefined
        ? clampPitchScale(options.pitchScale)
        : storedTuning.pitchScale
      : DEFAULT_PITCH_SCALE;
  const intonationScale =
    engine.type === "voicevox" && useVoiceTuning
      ? options?.intonationScale !== undefined
        ? clampIntonationScale(options.intonationScale)
        : storedTuning.intonationScale
      : DEFAULT_INTONATION_SCALE;
  const maxConcurrency = Math.max(
    1,
    Math.floor(options?.maxConcurrency ?? getDefaultSynthesisConcurrency(engine.type))
  );
  const playOpts = {
    onAmplitude: options?.onAmplitude,
    amplitudeSampleRate: options?.amplitudeSampleRate,
  };

  const interruptionToken = cancelActivePlayback();
  const controller = new AbortController();
  activeAbortController = controller;

  interface PendingSynthItem {
    text: string;
    resolve: (audio: ArrayBuffer | null) => void;
    reject: (err: unknown) => void;
  }

  const pendingSynth: PendingSynthItem[] = [];
  const playQueue: Array<Promise<ArrayBuffer | null>> = [];
  let inFlightSynth = 0;
  let closed = false;
  let aborted = false;
  let startedSpeaking = false;
  let firstError: unknown = null;
  let wakeResolver: (() => void) | null = null;

  const wakePlaybackLoop = () => {
    if (wakeResolver) {
      const resolve = wakeResolver;
      wakeResolver = null;
      resolve();
    }
  };

  const waitForQueueActivity = (): Promise<void> =>
    new Promise((resolve) => {
      wakeResolver = resolve;
    });

  const drainPendingAsNull = () => {
    while (pendingSynth.length > 0) {
      const item = pendingSynth.shift();
      item?.resolve(null);
    }
  };

  const abortSession = () => {
    if (aborted) return;
    aborted = true;
    closed = true;
    drainPendingAsNull();
    if (cancelledToken === interruptionToken) {
      cancelActivePlayback();
    } else {
      controller.abort();
    }
    wakePlaybackLoop();
  };

  const onInternalAbort = () => {
    if (!aborted) {
      aborted = true;
      closed = true;
      drainPendingAsNull();
      wakePlaybackLoop();
    }
  };
  controller.signal.addEventListener("abort", onInternalAbort, { once: true });

  const externalSignal = options?.signal;
  const onExternalAbort = () => abortSession();
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortSession();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const pumpSynth = () => {
    while (
      !aborted &&
      !controller.signal.aborted &&
      cancelledToken === interruptionToken &&
      inFlightSynth < maxConcurrency &&
      pendingSynth.length > 0
    ) {
      const item = pendingSynth.shift()!;
      inFlightSynth += 1;

      engine
        .synthesize(item.text, voiceId, {
          speechRate,
          pitchScale,
          intonationScale,
          signal: controller.signal,
        })
        .then((audio) => {
          if (aborted || controller.signal.aborted || cancelledToken !== interruptionToken) {
            item.resolve(null);
          } else {
            item.resolve(audio);
          }
        })
        .catch((err) => {
          if (
            aborted ||
            controller.signal.aborted ||
            cancelledToken !== interruptionToken ||
            isAbortError(err)
          ) {
            item.resolve(null);
          } else {
            item.reject(err);
          }
        })
        .finally(() => {
          inFlightSynth -= 1;
          pumpSynth();
        });
    }
  };

  const playbackPromise = (async () => {
    try {
      while (true) {
        if (aborted || controller.signal.aborted || cancelledToken !== interruptionToken) {
          break;
        }
        if (playQueue.length === 0) {
          if (closed) break;
          await waitForQueueActivity();
          continue;
        }

        const nextAudioPromise = playQueue.shift()!;
        let audioData: ArrayBuffer | null;
        try {
          audioData = await nextAudioPromise;
        } catch (err) {
          if (!aborted && !controller.signal.aborted && !isAbortError(err)) {
            firstError = err;
            abortSession();
          }
          break;
        }

        if (
          !audioData ||
          aborted ||
          controller.signal.aborted ||
          cancelledToken !== interruptionToken
        ) {
          break;
        }

        if (!startedSpeaking) {
          startedSpeaking = true;
          options?.onFirstAudioStart?.();
        }

        await playAudio(audioData, { ...playOpts, interruptionToken });
      }
    } finally {
      if (activeAbortController === controller) {
        activeAbortController = null;
      }
      controller.signal.removeEventListener("abort", onInternalAbort);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  })();

  return {
    enqueue(sentence: string) {
      if (closed || aborted || cancelledToken !== interruptionToken) return;
      const cleaned = cleanTextForTTS(sentence);
      if (!cleaned) return;

      const audioPromise = new Promise<ArrayBuffer | null>((resolve, reject) => {
        pendingSynth.push({ text: cleaned, resolve, reject });
      });
      // Prevent unhandled rejection if playback aborts before awaiting later queued items.
      audioPromise.catch(() => {});

      playQueue.push(audioPromise);
      pumpSynth();
      wakePlaybackLoop();
    },

    async finish(): Promise<void> {
      closed = true;
      wakePlaybackLoop();
      await playbackPromise;
      if (firstError !== null) {
        throw firstError;
      }
    },

    abort: abortSession,

    get hasStartedSpeaking(): boolean {
      return startedSpeaking;
    },
  };
}

/**
 * Synthesize and play text using the active engine.
 * Long text is split into sentences and synthesized with bounded concurrency
 * (1 for VOICEVOX CPU, 2 for other engines by default) while playing back strictly in order.
 */
export async function speak(text: string, options?: SpeakOptions): Promise<void> {
  const cleaned = cleanTextForTTS(text);
  if (!cleaned) return;

  const sentences = splitSentencesForTTS(cleaned);
  if (sentences.length === 0) return;

  const speaker = createStreamingSpeaker(options);
  for (const sentence of sentences) {
    speaker.enqueue(sentence);
  }
  await speaker.finish();
}

/**
 * Get all voice options for the active engine, flattened for UI selection.
 */
export async function getAllVoiceOptions(): Promise<VoiceOption[]> {
  const engine = getEngine();
  const speakers = await engine.getSpeakers();
  const options: VoiceOption[] = [];

  for (const speaker of speakers) {
    for (const style of speaker.styles) {
      options.push({
        id: style.id,
        name: `${speaker.name} (${style.name})`,
        speakerId: speaker.id,
        speakerName: speaker.name,
        styleName: style.name,
      });
    }
  }

  return options;
}

export function getDefaultVoiceId(): string {
  return getStoredVoiceId() || "";
}

/**
 * Load the active engine's voice-library policy when the engine exposes one.
 */
export async function getVoicePolicy(
  engineType: TTSEngineType,
  speakerId: string
): Promise<string | null> {
  const engine = getEngine(engineType);
  if (!engine.getSpeakerPolicy) return null;
  return engine.getSpeakerPolicy(speakerId);
}

export function setDefaultVoiceId(id: string): void {
  setStoredVoiceId(id);
}
