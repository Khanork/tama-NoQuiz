import { describe, expect, it } from "vitest";
import {
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  combineTranscriptParts,
} from "@/lib/voice-turn";

describe("useVoiceTurnController helpers", () => {
  it("keeps standard continuation grace and echo guard windows", () => {
    expect(VOICE_CONTINUATION_GRACE_MS).toBe(1200);
    expect(POST_TTS_ECHO_GUARD_MS).toBe(600);
  });

  it("combines non-empty Japanese transcript chunks without losing content", () => {
    expect(combineTranscriptParts(["  すみません、", "", "  コーヒーをください。 "])).toBe(
      "すみません、コーヒーをください。"
    );
    expect(combineTranscriptParts(["   ", ""])).toBe("");
  });

  it("only allows turn finalization when active, idle, silent, elapsed, and transcribed", () => {
    const ready = {
      isInactive: false,
      turnInFlight: false,
      speechActive: false,
      continuationElapsed: true,
      pendingTranscriptions: 0,
    };
    expect(canFinalizeVoiceTurn(ready)).toBe(true);
    expect(canFinalizeVoiceTurn({ ...ready, isInactive: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, turnInFlight: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, speechActive: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, continuationElapsed: false })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, pendingTranscriptions: 1 })).toBe(false);
  });
});
