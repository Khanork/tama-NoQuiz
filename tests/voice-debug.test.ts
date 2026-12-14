import { describe, expect, it } from "vitest";
import {
  EMPTY_VOICE_DEBUG_STATUS,
  base64WavToBytes,
  formatDebugDuration,
} from "@/services/voice-debug";

describe("voice-debug helpers", () => {
  it("defaults to capture OFF with zero buffered samples", () => {
    expect(EMPTY_VOICE_DEBUG_STATUS.mode).toBe("off");
    expect(EMPTY_VOICE_DEBUG_STATUS.maxSamples).toBe(0);
    expect(EMPTY_VOICE_DEBUG_STATUS.sampleCount).toBe(0);
    expect(EMPTY_VOICE_DEBUG_STATUS.samples).toEqual([]);
    expect(EMPTY_VOICE_DEBUG_STATUS.tempDirPath).toBeNull();
  });

  it("decodes base64 WAV payloads cleanly into exact byte arrays", () => {
    // "RIFF" in base64 is "UklGRg=="
    const bytes = base64WavToBytes("UklGRg==");
    expect(Array.from(bytes)).toEqual([0x52, 0x49, 0x46, 0x46]);
  });

  it("formats sample durations safely", () => {
    expect(formatDebugDuration(0)).toBe("0.0s");
    expect(formatDebugDuration(-100)).toBe("0.0s");
    expect(formatDebugDuration(2450)).toBe("2.5s");
    expect(formatDebugDuration(1200)).toBe("1.2s");
  });
});
