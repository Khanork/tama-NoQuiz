import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TTS_SYNTHESIS_CONCURRENCY,
  clampSpeechRate,
  clearStoredVoiceId,
  createStreamingSpeaker,
  DEFAULT_SPEECH_RATE,
  DEFAULT_VOICEVOX_SPEAKER_NAME,
  DEFAULT_VOICEVOX_STYLE_NAME,
  getEnglishVoiceDisplayName,
  getStoredEngineType,
  getStoredSpeechRate,
  getStoredVoiceId,
  initializeTTS,
  registerEngine,
  setStoredEngineType,
  setStoredSpeechRate,
  setStoredVoiceId,
  stopCurrentAudio,
  stripJapaneseReadingAnnotations,
  type TTSEngine,
} from "@/services/tts";
import { voicevoxEngine } from "@/services/tts-voicevox";
import { installMockBrowserStorage } from "./helpers/browser-env";

describe("tts.ts", () => {
  afterEach(() => {
    registerEngine(voicevoxEngine);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("strips inline Japanese reading annotations while preserving normal parentheses", () => {
    expect(stripJapaneseReadingAnnotations("毎日散歩（さんぽ）します。")).toBe("毎日散歩します。");
    expect(stripJapaneseReadingAnnotations("東京(とうきょう)へ行きます")).toBe("東京へ行きます");
    expect(stripJapaneseReadingAnnotations("コーヒー (hot) をください")).toBe(
      "コーヒー (hot) をください"
    );
  });

  it("clamps and rounds speech rate safely", () => {
    expect(clampSpeechRate(0.1)).toBe(0.5);
    expect(clampSpeechRate(3.5)).toBe(2);
    expect(clampSpeechRate(1.24)).toBe(1.2);
    expect(clampSpeechRate(Number.NaN)).toBe(DEFAULT_SPEECH_RATE);
  });

  it("translates known VOICEVOX speaker and style names to English", () => {
    expect(getEnglishVoiceDisplayName("ずんだもん (あまあま)")).toBe("Zundamon (Sweet)");
    expect(getEnglishVoiceDisplayName("琴詠ニア (ノーマル)")).toBe("Kotoyomi Nia (Normal)");
    expect(getEnglishVoiceDisplayName("CustomVoice")).toBe("CustomVoice");
  });

  it("persists TTS preferences and selects default VOICEVOX voice on first init", async () => {
    installMockBrowserStorage();

    expect(getStoredEngineType()).toBe("voicevox");
    expect(getStoredSpeechRate()).toBe(DEFAULT_SPEECH_RATE);
    expect(getStoredVoiceId()).toBeNull();

    setStoredSpeechRate(1.3);
    setStoredEngineType("sbv2");
    setStoredVoiceId("42");
    expect(getStoredSpeechRate()).toBe(1.3);
    expect(getStoredEngineType()).toBe("sbv2");
    expect(getStoredVoiceId()).toBe("42");

    clearStoredVoiceId();
    expect(getStoredVoiceId()).toBeNull();

    const mockVoicevox: TTSEngine = {
      name: "VOICEVOX",
      type: "voicevox",
      checkStatus: async () => true,
      getSpeakers: async () => [
        {
          name: "ずんだもん",
          id: "spk-zunda",
          styles: [{ name: "ノーマル", id: "3" }],
        },
        {
          name: DEFAULT_VOICEVOX_SPEAKER_NAME,
          id: "spk-nia",
          styles: [{ name: DEFAULT_VOICEVOX_STYLE_NAME, id: "74" }],
        },
      ],
      synthesize: async () => new ArrayBuffer(0),
    };

    registerEngine(mockVoicevox);
    const init = await initializeTTS("voicevox");
    expect(init).toEqual({
      available: true,
      speakerId: "74",
      speakerName: `${DEFAULT_VOICEVOX_SPEAKER_NAME} (${DEFAULT_VOICEVOX_STYLE_NAME})`,
    });
    expect(getStoredVoiceId()).toBe("74");
  });

  it("caps TTS synthesis concurrency to 2 and plays sentences in strict FIFO order", async () => {
    installMockBrowserStorage();
    setStoredEngineType("voicevox");
    setStoredVoiceId("2");

    const playedOrder: number[] = [];
    class FakeAudioContext {
      state = "running";
      destination = {};
      async resume() {}
      async decodeAudioData(buf: ArrayBuffer) {
        return { marker: new Uint8Array(buf)[0] };
      }
      createBufferSource() {
        const src: {
          buffer: { marker: number } | null;
          onended: (() => void) | null;
          connect: () => void;
          start: () => void;
          stop: () => void;
        } = {
          buffer: null,
          onended: null,
          connect: () => {},
          start: () => {
            if (src.buffer) playedOrder.push(src.buffer.marker);
            setTimeout(() => src.onended?.(), 5);
          },
          stop: () => {
            src.onended?.();
          },
        };
        return src;
      }
    }
    vi.stubGlobal("AudioContext", FakeAudioContext);

    let inFlight = 0;
    let maxInFlight = 0;
    const delays = [35, 5, 25, 5, 10]; // sentence 2 resolves much faster than sentence 1
    let idx = 0;

    const mockEngine: TTSEngine = {
      name: "MockVV",
      type: "voicevox",
      checkStatus: async () => true,
      getSpeakers: async () => [],
      synthesize: async (_text, _voiceId, options) => {
        const myIndex = idx++;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        expect(options?.signal).toBeDefined();
        await new Promise((r) => setTimeout(r, delays[myIndex]));
        inFlight -= 1;
        return new Uint8Array([myIndex + 1]).buffer;
      },
    };
    registerEngine(mockEngine);

    let firstAudioStarts = 0;
    const speaker = createStreamingSpeaker({
      onFirstAudioStart: () => {
        firstAudioStarts += 1;
      },
    });
    expect(TTS_SYNTHESIS_CONCURRENCY).toBe(2);

    ["一文目。", "二文目。", "三文目。", "四文目。", "五文目。"].forEach((s) =>
      speaker.enqueue(s)
    );
    await speaker.finish();

    expect(maxInFlight).toBe(2);
    expect(playedOrder).toEqual([1, 2, 3, 4, 5]);
    expect(firstAudioStarts).toBe(1);
    expect(speaker.hasStartedSpeaking).toBe(true);
  });

  it("aborts in-flight synthesis and skips remaining queued sentences when interrupted", async () => {
    installMockBrowserStorage();
    setStoredEngineType("voicevox");
    setStoredVoiceId("2");

    const startedTexts: string[] = [];
    const seenSignals: AbortSignal[] = [];

    const mockEngine: TTSEngine = {
      name: "MockVV",
      type: "voicevox",
      checkStatus: async () => true,
      getSpeakers: async () => [],
      synthesize: async (text, _voiceId, options) => {
        startedTexts.push(text);
        if (options?.signal) seenSignals.push(options.signal);
        return await new Promise<ArrayBuffer>((_resolve, reject) => {
          options?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        });
      },
    };
    registerEngine(mockEngine);

    const externalAbort = new AbortController();
    const speaker = createStreamingSpeaker({ signal: externalAbort.signal });
    speaker.enqueue("一文目。");
    speaker.enqueue("二文目。");
    speaker.enqueue("三文目。");
    speaker.enqueue("四文目。");

    // Only 2 requests should be in-flight due to concurrency cap
    expect(startedTexts).toEqual(["一文目。", "二文目。"]);

    externalAbort.abort();
    await speaker.finish();

    expect(seenSignals).toHaveLength(2);
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
    // Remaining queued sentences must never be dispatched after abort
    expect(startedTexts).toEqual(["一文目。", "二文目。"]);
    stopCurrentAudio();
  });

  it("forwards AbortSignal to VOICEVOX audio_query and synthesis fetches", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ speedScale: 1.0 }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => new ArrayBuffer(8),
      } as Response);

    const controller = new AbortController();
    await voicevoxEngine.synthesize("こんにちは。", "2", {
      speechRate: 1.1,
      signal: controller.signal,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0][1]?.signal).toBe(controller.signal);
    expect(fetchSpy.mock.calls[1][1]?.signal).toBe(controller.signal);
  });
});
