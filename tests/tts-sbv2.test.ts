import { afterEach, describe, expect, it, vi } from "vitest";
import { sbv2Engine, speechRateToSbv2Length } from "@/services/tts-sbv2";

describe("tts-sbv2", () => {
  afterEach(() => {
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
});
