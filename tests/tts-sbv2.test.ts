import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeVoiceId,
  SBV2_METADATA_TIMEOUT_MS,
  SBV2_SYNTHESIS_TIMEOUT_MS,
  sbv2Engine,
  speechRateToSbv2Length,
} from "@/services/tts-sbv2";

describe("tts-sbv2", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("converts speaking speed multipliers into inverse SBV2 length values", () => {
    expect(speechRateToSbv2Length(1.0)).toBe(1.0);
    expect(speechRateToSbv2Length(1.25)).toBe(0.8);
    expect(speechRateToSbv2Length(0.8)).toBe(1.25);
  });

  it("clamps out-of-range rates and ignores invalid inputs", () => {
    expect(speechRateToSbv2Length(0.2)).toBe(2.0);
    expect(speechRateToSbv2Length(4.0)).toBe(0.5);
    expect(speechRateToSbv2Length(undefined)).toBeUndefined();
    expect(speechRateToSbv2Length(0)).toBeUndefined();
    expect(speechRateToSbv2Length(-1)).toBeUndefined();
  });

  it("passes speaker_name and computed length query params in synthesize()", async () => {
    const mockArrayBuffer = new ArrayBuffer(8);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      arrayBuffer: async () => mockArrayBuffer,
    } as Response);

    const audio = await sbv2Engine.synthesize("こんにちは", "1:Koharu:Happy", {
      speechRate: 1.25,
    });

    expect(audio).toBe(mockArrayBuffer);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const calledUrl = new URL(String(fetchSpy.mock.calls[0][0]));
    expect(calledUrl.pathname).toBe("/voice");
    expect(calledUrl.searchParams.get("model_id")).toBe("1");
    expect(calledUrl.searchParams.get("speaker_name")).toBe("Koharu");
    expect(calledUrl.searchParams.get("style")).toBe("Happy");
    expect(calledUrl.searchParams.get("length")).toBe("0.80");
  });

  it("times out stalled SBV2 status checks (10s) and synthesis requests (30s) while preserving external abort", async () => {
    vi.useFakeTimers();

    const abortAwareFetch = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        })
    );

    // 1. Metadata / status timeout (10s) -> returns false
    const statusPromise = sbv2Engine.checkStatus();
    await vi.advanceTimersByTimeAsync(SBV2_METADATA_TIMEOUT_MS);
    await expect(statusPromise).resolves.toBe(false);

    // 2. Synthesis timeout (30s) -> rejects with timeout error
    const synthPromise = sbv2Engine.synthesize("テスト", "0:Speaker:Neutral");
    const synthAssertion = expect(synthPromise).rejects.toThrow(/SBV2 synthesis timed out after 30s/);
    await vi.advanceTimersByTimeAsync(SBV2_SYNTHESIS_TIMEOUT_MS);
    await synthAssertion;

    // 3. External caller abort still rejects immediately as AbortError (not timeout)
    const external = new AbortController();
    const abortedPromise = sbv2Engine.synthesize("テスト", "0:Speaker:Neutral", {
      signal: external.signal,
    });
    const abortAssertion = expect(abortedPromise).rejects.toThrow("Aborted");
    external.abort();
    await abortAssertion;

    expect(abortAwareFetch).toHaveBeenCalledTimes(3);
  });

  it("falls back to default SBV2 voice (model_id=0, Neutral) for malformed, empty, or VOICEVOX voiceIds", async () => {
    expect(decodeVoiceId("bad")).toEqual({ modelId: 0, speakerName: "", styleName: "Neutral" });
    expect(decodeVoiceId("")).toEqual({ modelId: 0, speakerName: "", styleName: "Neutral" });
    expect(decodeVoiceId("2")).toEqual({ modelId: 0, speakerName: "", styleName: "Neutral" });
    expect(decodeVoiceId("bad:Koharu:Happy")).toEqual({
      modelId: 0,
      speakerName: "",
      styleName: "Neutral",
    });

    const mockArrayBuffer = new ArrayBuffer(8);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      arrayBuffer: async () => mockArrayBuffer,
    } as Response);

    for (const invalidId of ["bad", "", "2"]) {
      await sbv2Engine.synthesize("テスト", invalidId);
    }

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const call of fetchSpy.mock.calls) {
      const calledUrl = new URL(String(call[0]));
      expect(calledUrl.searchParams.get("model_id")).toBe("0");
      expect(calledUrl.searchParams.get("style")).toBe("Neutral");
      expect(calledUrl.searchParams.get("speaker_name")).toBeNull();
    }
  });
});
