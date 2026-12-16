import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mergeAsrConfidences,
  shouldReviewTranscript,
} from "@/lib/voice-turn";
import {
  cycleVoiceTranscriptReviewMode,
  getVoiceTranscriptReviewMode,
  setVoiceTranscriptReviewMode,
} from "@/services/voice-input";
import type { AsrConfidence } from "@/types";

const highConfidence: AsrConfidence = {
  avgLogprob: -0.15,
  minTokenProb: 0.82,
  noSpeechProb: 0.04,
  lowConfidence: false,
  lowConfidenceSpans: [],
};

const lowConfidence: AsrConfidence = {
  avgLogprob: -0.82,
  minTokenProb: 0.24,
  noSpeechProb: 0.18,
  lowConfidence: true,
  lowConfidenceSpans: [{ text: "予約", prob: 0.24 }],
};

describe("ASR confidence & pre-send transcript review helpers", () => {
  it("decides whether to open transcript review based on mode and confidence", () => {
    expect(shouldReviewTranscript("off", highConfidence)).toBe(false);
    expect(shouldReviewTranscript("off", lowConfidence)).toBe(false);
    expect(shouldReviewTranscript("off", undefined)).toBe(false);

    expect(shouldReviewTranscript("low-confidence", highConfidence)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", lowConfidence)).toBe(true);
    expect(shouldReviewTranscript("low-confidence", undefined)).toBe(false);

    expect(shouldReviewTranscript("always", highConfidence)).toBe(true);
    expect(shouldReviewTranscript("always", lowConfidence)).toBe(true);
    expect(shouldReviewTranscript("always", undefined)).toBe(true);
  });

  it("merges multi-chunk ASR confidences conservatively", () => {
    expect(mergeAsrConfidences([])).toBeUndefined();
    expect(mergeAsrConfidences([undefined, undefined])).toBeUndefined();
    expect(mergeAsrConfidences([highConfidence])).toEqual(highConfidence);

    const merged = mergeAsrConfidences([highConfidence, undefined, lowConfidence]);
    expect(merged).toBeDefined();
    expect(merged!.avgLogprob).toBeCloseTo((-0.15 + -0.82) / 2, 5);
    expect(merged!.minTokenProb).toBeCloseTo(0.24, 5);
    expect(merged!.noSpeechProb).toBeCloseTo(0.18, 5);
    expect(merged!.lowConfidence).toBe(true);
    expect(merged!.lowConfidenceSpans).toEqual([{ text: "予約", prob: 0.24 }]);
  });

  describe("voiceTranscriptReview storage preference", () => {
    const store = new Map<string, string>();
    const dispatchEvent = vi.fn();

    beforeEach(() => {
      store.clear();
      dispatchEvent.mockClear();
      vi.stubGlobal("localStorage", {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
      });
      vi.stubGlobal("window", { dispatchEvent });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("defaults to low-confidence and persists valid modes", () => {
      expect(getVoiceTranscriptReviewMode()).toBe("low-confidence");

      setVoiceTranscriptReviewMode("always");
      expect(getVoiceTranscriptReviewMode()).toBe("always");
      expect(dispatchEvent).toHaveBeenCalledTimes(1);

      setVoiceTranscriptReviewMode("off");
      expect(getVoiceTranscriptReviewMode()).toBe("off");

      store.set("tama_voice_transcript_review", "unexpected-value");
      expect(getVoiceTranscriptReviewMode()).toBe("low-confidence");
    });

    it("cycles through low-confidence -> always -> off -> low-confidence", () => {
      expect(cycleVoiceTranscriptReviewMode("low-confidence")).toBe("always");
      expect(cycleVoiceTranscriptReviewMode("always")).toBe("off");
      expect(cycleVoiceTranscriptReviewMode("off")).toBe("low-confidence");
    });
  });
});
