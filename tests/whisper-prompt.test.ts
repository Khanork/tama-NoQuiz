import { describe, expect, it } from "vitest";
import { buildWhisperInitialPrompt } from "@/lib/whisper-prompt";

describe("buildWhisperInitialPrompt", () => {
  it("includes only real scenario title, learner name, and deduplicated vocabulary without generic boilerplate", () => {
    const prompt = buildWhisperInitialPrompt({
      userName: "ガン",
      scenarioTitleJa: "カフェで注文",
      dueVocab: [
        { word: "アイスコーヒー", reading: "あいすこーひー" },
        { word: "予約", reading: "よやく" },
        { word: "予約", reading: "よやく" },
      ],
      focusPhrases: ["ひとつください", "アイスコーヒー"],
    });

    expect(prompt).toBe("カフェで注文。ガン。アイスコーヒー、予約、ひとつください。");
    expect(prompt).not.toContain("日本語の会話");
  });

  it("bounds overly long prompts cleanly within 200 characters", () => {
    const prompt = buildWhisperInitialPrompt({
      scenarioTitleJa: "京都の旅行計画について相談する",
      focusPhrases: Array.from({ length: 30 }, (_, i) => `おすすめの観光スポット${i + 1}`),
    });

    expect(prompt).toBeDefined();
    expect(prompt!.length).toBeLessThanOrEqual(200);
    expect(prompt!.endsWith("。")).toBe(true);
  });

  it("returns undefined when no real scenario or vocabulary hints exist", () => {
    expect(buildWhisperInitialPrompt({})).toBeUndefined();
    expect(buildWhisperInitialPrompt({ scenarioTitleJa: "   ", dueVocab: [] })).toBeUndefined();
  });
});
