import { describe, expect, it } from "vitest";
import { buildWhisperInitialPrompt } from "@/lib/whisper-prompt";

describe("buildWhisperInitialPrompt", () => {
  it("includes scenario title, learner name, and deduplicated vocabulary with Japanese punctuation", () => {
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

    expect(prompt).toBe(
      "日本語の会話。カフェで注文。名前はガン。アイスコーヒー、予約、ひとつください。"
    );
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

  it("still provides a minimal Japanese punctuation hint when optional fields are empty", () => {
    expect(buildWhisperInitialPrompt({})).toBe("日本語の会話。");
  });
});
