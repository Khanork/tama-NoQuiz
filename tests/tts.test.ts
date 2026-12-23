import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TTS_SYNTHESIS_CONCURRENCY,
  VOICEVOX_CPU_SYNTHESIS_CONCURRENCY,
  clampIntonationScale,
  clampPitchScale,
  clampSpeechRate,
  clearStoredVoiceId,
  clearStoredVoiceTuningMap,
  createStreamingSpeaker,
  DEFAULT_INTONATION_SCALE,
  DEFAULT_PITCH_SCALE,
  DEFAULT_SPEECH_RATE,
  DEFAULT_VOICEVOX_SPEAKER_NAME,
  DEFAULT_VOICEVOX_STYLE_NAME,
  getDefaultSynthesisConcurrency,
  getEnglishVoiceDisplayName,
  getStoredEngineType,
  getStoredSpeechRate,
  getStoredVoiceId,
  getStoredVoiceTuning,
  getStoredVoiceTuningMap,
  initializeTTS,
  registerEngine,
  resetStoredVoiceTuning,
  setStoredEngineType,
  setStoredSpeechRate,
  setStoredVoiceId,
  setStoredVoiceTuning,
  speak,
  stopCurrentAudio,
  stripJapaneseReadingAnnotations,
  type TTSEngine,
} from "@/services/tts";
import {
  DEFAULT_VOICEVOX_SPEAKER_ID,
  parseVoicevoxSpeakerId,
  VOICEVOX_METADATA_TIMEOUT_MS,
  VOICEVOX_SYNTHESIS_TIMEOUT_MS,
  VOICEVOX_WARMUP_TIMEOUT_MS,
  voicevoxEngine,
} from "@/services/tts-voicevox";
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

  it("clamps pitchScale and intonationScale safely for bad and out-of-range inputs", () => {
    expect(clampPitchScale(Number.NaN)).toBe(DEFAULT_PITCH_SCALE);
    expect(clampPitchScale(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PITCH_SCALE);
    expect(clampPitchScale(Number.NEGATIVE_INFINITY)).toBe(DEFAULT_PITCH_SCALE);
    expect(clampPitchScale("0.1" as unknown as number)).toBe(DEFAULT_PITCH_SCALE);
    expect(clampPitchScale(-0.9)).toBe(-0.15);
    expect(clampPitchScale(0.9)).toBe(0.15);
    expect(clampPitchScale(0.034)).toBe(0.03);
    expect(Object.is(clampPitchScale(-0.001), 0)).toBe(true);

    expect(clampIntonationScale(Number.NaN)).toBe(DEFAULT_INTONATION_SCALE);
    expect(clampIntonationScale(Number.POSITIVE_INFINITY)).toBe(DEFAULT_INTONATION_SCALE);
    expect(clampIntonationScale("1.2" as unknown as number)).toBe(DEFAULT_INTONATION_SCALE);
    expect(clampIntonationScale(-1)).toBe(0.5);
    expect(clampIntonationScale(3)).toBe(1.5);
    expect(clampIntonationScale(1.13)).toBe(1.15);
  });

  it("stores, reads, and resets voice tuning per speakerId without touching speechRate", () => {
    installMockBrowserStorage();
    setStoredSpeechRate(1.3);

    expect(getStoredVoiceTuning("2")).toEqual({ pitchScale: 0, intonationScale: 1 });

    setStoredVoiceTuning("2", { pitchScale: 0.08, intonationScale: 1.25 });
    setStoredVoiceTuning("11", { pitchScale: -0.2, intonationScale: 2.5 });

    expect(getStoredVoiceTuning("2")).toEqual({ pitchScale: 0.08, intonationScale: 1.25 });
    expect(getStoredVoiceTuning("11")).toEqual({ pitchScale: -0.15, intonationScale: 1.5 });
    expect(getStoredVoiceTuning("74")).toEqual({ pitchScale: 0, intonationScale: 1 });

    resetStoredVoiceTuning("2");
    expect(getStoredVoiceTuning("2")).toEqual({ pitchScale: 0, intonationScale: 1 });
    expect(getStoredVoiceTuning("11")).toEqual({ pitchScale: -0.15, intonationScale: 1.5 });
    expect(getStoredSpeechRate()).toBe(1.3);

    clearStoredVoiceTuningMap();
    expect(getStoredVoiceTuningMap()).toEqual({});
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

  it("defaults VOICEVOX CPU synthesis concurrency to 1 and plays sentences in strict FIFO order", async () => {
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
    const delays = [20, 5, 15, 5];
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

    expect(VOICEVOX_CPU_SYNTHESIS_CONCURRENCY).toBe(1);
    expect(getDefaultSynthesisConcurrency("voicevox")).toBe(1);
    expect(getDefaultSynthesisConcurrency("sbv2")).toBe(TTS_SYNTHESIS_CONCURRENCY);

    let firstAudioStarts = 0;
    const speaker = createStreamingSpeaker({
      onFirstAudioStart: () => {
        firstAudioStarts += 1;
      },
    });

    ["一文目。", "二文目。", "三文目。", "四文目。"].forEach((s) =>
      speaker.enqueue(s)
    );
    await speaker.finish();

    expect(maxInFlight).toBe(1);
    expect(playedOrder).toEqual([1, 2, 3, 4]);
    expect(firstAudioStarts).toBe(1);
    expect(speaker.hasStartedSpeaking).toBe(true);

    // Also verify explicit concurrency=2 (e.g. SBV2 default) caps at 2 and preserves FIFO order.
    playedOrder.length = 0;
    inFlight = 0;
    maxInFlight = 0;
    idx = 0;
    const delaysC2 = [35, 5, 25, 5, 10];
    registerEngine({
      ...mockEngine,
      synthesize: async (_text, _voiceId, options) => {
        const myIndex = idx++;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        expect(options?.signal).toBeDefined();
        await new Promise((r) => setTimeout(r, delaysC2[myIndex]));
        inFlight -= 1;
        return new Uint8Array([myIndex + 1]).buffer;
      },
    });

    let c2FirstStarts = 0;
    const speakerC2 = createStreamingSpeaker({
      maxConcurrency: TTS_SYNTHESIS_CONCURRENCY,
      onFirstAudioStart: () => {
        c2FirstStarts += 1;
      },
    });
    expect(TTS_SYNTHESIS_CONCURRENCY).toBe(2);

    ["一文目。", "二文目。", "三文目。", "四文目。", "五文目。"].forEach((s) =>
      speakerC2.enqueue(s)
    );
    await speakerC2.finish();

    expect(maxInFlight).toBe(2);
    expect(playedOrder).toEqual([1, 2, 3, 4, 5]);
    expect(c2FirstStarts).toBe(1);
    expect(speakerC2.hasStartedSpeaking).toBe(true);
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

    // Only 1 request should be in-flight for VOICEVOX CPU default concurrency
    expect(startedTexts).toEqual(["一文目。"]);

    externalAbort.abort();
    await speaker.finish();

    expect(seenSignals).toHaveLength(1);
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
    // Remaining queued sentences must never be dispatched after abort
    expect(startedTexts).toEqual(["一文目。"]);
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
    expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchSpy.mock.calls[1][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(fetchSpy.mock.calls[0][1]?.signal?.aborted).toBe(false);
    expect(fetchSpy.mock.calls[1][1]?.signal?.aborted).toBe(false);

    controller.abort();
    await expect(
      voicevoxEngine.synthesize("こんにちは。", "2", { signal: controller.signal })
    ).rejects.toThrow("Aborted");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("warms up uninitialized VOICEVOX speakers via /initialize_speaker and deduplicates in-flight calls", async () => {
    let resolveInit!: () => void;
    const initGate = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        json: async () => false,
      } as Response)
      .mockImplementationOnce(async () => {
        await initGate;
        return { ok: true } as Response;
      });

    const p1 = voicevoxEngine.warmupVoice!("74");
    const p2 = voicevoxEngine.warmupVoice!("74");
    resolveInit();
    await Promise.all([p1, p2]);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/is_initialized_speaker?speaker=74");
    expect(String(fetchSpy.mock.calls[1][0])).toContain(
      "/initialize_speaker?speaker=74&skip_reinit=true"
    );
    expect(fetchSpy.mock.calls[1][1]?.method).toBe("POST");
  });

  it("skips /initialize_speaker when speaker is already initialized and warms up non-blocking on initializeTTS", async () => {
    installMockBrowserStorage();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      json: async () => true,
    } as Response);

    await voicevoxEngine.warmupVoice!("2");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/is_initialized_speaker?speaker=2");

    const warmedIds: string[] = [];
    const mockEngine: TTSEngine = {
      name: "VOICEVOX",
      type: "voicevox",
      checkStatus: async () => true,
      getSpeakers: async () => [
        {
          name: DEFAULT_VOICEVOX_SPEAKER_NAME,
          id: "spk-nia",
          styles: [{ name: DEFAULT_VOICEVOX_STYLE_NAME, id: "74" }],
        },
      ],
      warmupVoice: async (id) => {
        warmedIds.push(id);
        throw new Error("simulated warmup failure");
      },
      synthesize: async () => new ArrayBuffer(0),
    };
    registerEngine(mockEngine);

    const init = await initializeTTS("voicevox");
    expect(init.available).toBe(true);
    expect(init.speakerId).toBe("74");
    expect(warmedIds).toEqual(["74"]);
  });

  it("sends clamped pitchScale and intonationScale to VOICEVOX /synthesis and honors useVoiceTuning=false", async () => {
    installMockBrowserStorage();
    setStoredEngineType("voicevox");
    setStoredVoiceId("2");
    setStoredSpeechRate(1.2);
    setStoredVoiceTuning("2", { pitchScale: 0.07, intonationScale: 1.2 });

    const synthesisBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/audio_query")) {
        return new Response(
          JSON.stringify({ speedScale: 1.0, pitchScale: 0.0, intonationScale: 1.0 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/synthesis")) {
        synthesisBodies.push(JSON.parse(String(init?.body)));
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Direct engine call with out-of-range values gets clamped before POST /synthesis.
    await voicevoxEngine.synthesize("こんにちは。", "2", {
      speechRate: 1.2,
      pitchScale: 0.9,
      intonationScale: 0.1,
    });
    expect(synthesisBodies[0]).toEqual({
      speedScale: 1.2,
      pitchScale: 0.15,
      intonationScale: 0.5,
    });

    // speak() with default useVoiceTuning (true) applies stored per-speaker tuning.
    await speak("こんにちは。");
    expect(synthesisBodies[1]).toEqual({
      speedScale: 1.2,
      pitchScale: 0.07,
      intonationScale: 1.2,
    });

    // speak() with useVoiceTuning=false (Shadow Mode) resets pitch=0.0 & intonation=1.0, keeps speedRate.
    await speak("こんにちは。", { useVoiceTuning: false });
    expect(synthesisBodies[2]).toEqual({
      speedScale: 1.2,
      pitchScale: 0,
      intonationScale: 1,
    });
  });

  it("enforces VOICEVOX timeouts (10s metadata, 30s synthesis, 120s warmup) and preserves external abort", async () => {
    vi.useFakeTimers();
    try {
      const abortOnSignal = (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        });

      const fetchMock = vi.fn(abortOnSignal);
      vi.stubGlobal("fetch", fetchMock);

      // 1. /version times out after 10s -> checkStatus returns false
      const statusPromise = voicevoxEngine.checkStatus();
      await vi.advanceTimersByTimeAsync(VOICEVOX_METADATA_TIMEOUT_MS);
      await expect(statusPromise).resolves.toBe(false);

      // 2. /audio_query times out after 30s -> rejects with clear timeout error
      const queryPromise = voicevoxEngine.synthesize("こんにちは。", "2");
      const queryAssertion = expect(queryPromise).rejects.toThrow(
        /VOICEVOX audio_query timed out after 30s/
      );
      await vi.advanceTimersByTimeAsync(VOICEVOX_SYNTHESIS_TIMEOUT_MS);
      await queryAssertion;

      // 3. External AbortSignal still cancels immediately as AbortError (not timeout)
      const external = new AbortController();
      const externalAbortPromise = voicevoxEngine.synthesize("こんにちは。", "2", {
        signal: external.signal,
      });
      const externalAbortAssertion = expect(externalAbortPromise).rejects.toThrow("Aborted");
      external.abort();
      await externalAbortAssertion;

      // 4. warmupVoice: /is_initialized_speaker -> false, then /initialize_speaker hangs -> 120s timeout settles cleanly
      let initAborted = false;
      fetchMock.mockImplementation((input, init) => {
        const url = String(input);
        if (url.includes("/is_initialized_speaker")) {
          return Promise.resolve(new Response("false", { status: 200 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              initAborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true }
          );
        });
      });

      const warmupPromise = voicevoxEngine.warmupVoice!("2");
      await vi.advanceTimersByTimeAsync(VOICEVOX_WARMUP_TIMEOUT_MS - 1_000);
      expect(initAborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await warmupPromise;
      expect(initAborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to default VOICEVOX speaker (2) for malformed, empty, or cross-engine voiceIds", async () => {
    expect(parseVoicevoxSpeakerId("bad")).toBe(DEFAULT_VOICEVOX_SPEAKER_ID);
    expect(parseVoicevoxSpeakerId("")).toBe(DEFAULT_VOICEVOX_SPEAKER_ID);
    expect(parseVoicevoxSpeakerId("   ")).toBe(DEFAULT_VOICEVOX_SPEAKER_ID);
    expect(parseVoicevoxSpeakerId("0:Koharu:Happy")).toBe(DEFAULT_VOICEVOX_SPEAKER_ID);
    expect(parseVoicevoxSpeakerId("-3")).toBe(DEFAULT_VOICEVOX_SPEAKER_ID);
    expect(parseVoicevoxSpeakerId("14")).toBe(14);

    const seenSpeakers: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        seenSpeakers.push(url.searchParams.get("speaker") ?? "");
        if (url.pathname === "/audio_query") {
          return new Response(JSON.stringify({ speedScale: 1.0 }), { status: 200 });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      })
    );

    for (const invalidId of ["bad", "", "0:Koharu:Happy"]) {
      await voicevoxEngine.synthesize("テスト", invalidId);
    }
    expect(seenSpeakers).toEqual(["2", "2", "2", "2", "2", "2"]);
    expect(seenSpeakers).not.toContain("NaN");
  });

  it("propagates VOICEVOX timeout errors from createStreamingSpeaker.finish() instead of treating them as user abort", async () => {
    vi.useFakeTimers();
    try {
      installMockBrowserStorage();
      setStoredEngineType("voicevox");
      setStoredVoiceId("2");
      registerEngine(voicevoxEngine);

      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_input: RequestInfo | URL, init?: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                "abort",
                () => reject(new DOMException("Aborted", "AbortError")),
                { once: true }
              );
            })
        )
      );

      const speaker = createStreamingSpeaker();
      speaker.enqueue("こんにちは。");
      const finishPromise = speaker.finish();
      const rejection = expect(finishPromise).rejects.toThrow(
        /VOICEVOX audio_query timed out after 30s/
      );

      await vi.advanceTimersByTimeAsync(VOICEVOX_SYNTHESIS_TIMEOUT_MS);
      await rejection;
    } finally {
      stopCurrentAudio();
      vi.useRealTimers();
    }
  });
});
