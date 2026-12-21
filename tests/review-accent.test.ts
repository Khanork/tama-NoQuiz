import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CONVERSATION_ACCENT_PRACTICE_KEY,
  getConversationAccentPractice,
  getVoiceTranscriptReviewMode,
  setConversationAccentPractice,
  setVoiceTranscriptReviewMode,
} from "@/services/voice-input";
import { installMockBrowserStorage } from "./helpers/browser-env";

vi.mock("@/services/tts", () => ({
  speak: vi.fn(async () => {}),
  stopCurrentAudio: vi.fn(),
}));

import { speak } from "@/services/tts";
import { playReferenceAccentAudio } from "@/lib/voice-reference-audio";

describe("conversation accent practice (REVIEW-PITCH-A)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults to OFF and toggles persistence without altering review mode", () => {
    const { dispatchedEvents } = installMockBrowserStorage();

    expect(CONVERSATION_ACCENT_PRACTICE_KEY).toBe("tama_conversation_accent_practice");
    expect(getConversationAccentPractice()).toBe(false);

    setVoiceTranscriptReviewMode("off");
    setConversationAccentPractice(true);
    expect(getConversationAccentPractice()).toBe(true);
    expect(localStorage.getItem(CONVERSATION_ACCENT_PRACTICE_KEY)).toBe("1");
    expect(getVoiceTranscriptReviewMode()).toBe("off");

    setConversationAccentPractice(false);
    expect(getConversationAccentPractice()).toBe(false);
    expect(localStorage.getItem(CONVERSATION_ACCENT_PRACTICE_KEY)).toBeNull();
    expect(getVoiceTranscriptReviewMode()).toBe("off");
    expect(dispatchedEvents.filter((name) => name === "tama-config-changed").length).toBeGreaterThanOrEqual(2);
  });

  it("plays reference audio with useVoiceTuning: false and skips blank text", async () => {
    await playReferenceAccentAudio("   ");
    expect(speak).not.toHaveBeenCalled();

    await playReferenceAccentAudio("  橋の近くのレストラン  ");
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith("橋の近くのレストラン", {
      useVoiceTuning: false,
    });
  });

  it("never auto-plays reference audio inside useEffect", () => {
    const src = readFileSync(
      resolve(__dirname, "../src/components/conversation/VoiceTranscriptReviewBar.tsx"),
      "utf-8"
    );
    const effectBlocks = src.match(/useEffect\(\(\) => \{[\s\S]*?\}, \[[^\]]*\]\);/g) ?? [];
    expect(effectBlocks.length).toBeGreaterThan(0);
    for (const block of effectBlocks) {
      expect(block).not.toMatch(/playReferenceAccentAudio|\bspeak\(/);
    }
    expect(src).toContain("onClick={handleToggleReference}");
  });
});
