import { describe, expect, it } from "vitest";
import {
  buildShadowSessionMessages,
  compareShadowAttempt,
  getShadowPairs,
  normalizeShadowText,
  shadowScriptHasRequiredMetadata,
  summarizeShadowAttempts,
} from "@/services/shadow";
import type { ShadowScript } from "@/types";

describe("shadow.ts", () => {
  it("normalizes katakana to hiragana and strips Japanese punctuation/spaces", () => {
    expect(normalizeShadowText("コーヒーを、ください！")).toBe("こーひーをください");
    expect(normalizeShadowText("  こんにちは。　元気ですか？ ")).toBe("こんにちは元気ですか");
  });

  it("classifies close, partial, off, and empty shadow attempts", () => {
    const exact = compareShadowAttempt("コーヒーをください。", "こーひーをください");
    expect(exact.result).toBe("close");
    expect(exact.similarity).toBe(1);

    const partial = compareShadowAttempt("あしたのよていはなんですか", "あしたのよていは");
    expect(partial.result).toBe("partial");
    expect(partial.similarity).toBeGreaterThanOrEqual(0.5);
    expect(partial.similarity).toBeLessThan(0.84);

    const off = compareShadowAttempt("おはようございます", "さようなら");
    expect(off.result).toBe("off");

    const empty = compareShadowAttempt("おはようございます", "   ");
    expect(empty.result).toBe("off");
    expect(empty.similarity).toBe(0);
  });

  it("validates alternating shadow pairs and rejects malformed scripts", () => {
    const validScript: ShadowScript = {
      id: "sc-1",
      scenarioId: "cafe",
      generatedAt: "2026-01-01T00:00:00Z",
      turns: [
        { speaker: "assistant", text: "いらっしゃいませ。", speakerLabel: "店員" },
        { speaker: "user", text: "コーヒーをください。", reading: "こーひーをください。" },
      ],
      focusPhrases: ["ください"],
    };

    const pairs = getShadowPairs(validScript);
    expect(pairs).toHaveLength(1);
    expect(pairs[0].assistant.text).toBe("いらっしゃいませ。");
    expect(pairs[0].user.text).toBe("コーヒーをください。");
    expect(shadowScriptHasRequiredMetadata(validScript)).toBe(true);

    expect(() =>
      getShadowPairs({ ...validScript, turns: [validScript.turns[0]] })
    ).toThrow(/even number/i);

    expect(() =>
      getShadowPairs({
        ...validScript,
        turns: [validScript.turns[1], validScript.turns[0]],
      })
    ).toThrow(/alternate/i);

    expect(() =>
      getShadowPairs({
        ...validScript,
        turns: [
          { speaker: "assistant", text: "   ", speakerLabel: "店員" },
          { speaker: "user", text: "はい", reading: "はい" },
        ],
      })
    ).toThrow(/empty/i);
  });

  it("detects missing required metadata on assistant speakerLabel or user reading", () => {
    const missingReading: ShadowScript = {
      id: "sc-2",
      scenarioId: "cafe",
      generatedAt: "2026-01-01T00:00:00Z",
      turns: [
        { speaker: "assistant", text: "いらっしゃいませ。", speakerLabel: "店員" },
        { speaker: "user", text: "水をお願いします。" },
      ],
      focusPhrases: [],
    };
    expect(shadowScriptHasRequiredMetadata(missingReading)).toBe(false);

    const missingSpeakerLabel: ShadowScript = {
      ...missingReading,
      turns: [
        { speaker: "assistant", text: "いらっしゃいませ。" },
        { speaker: "user", text: "水をお願いします。", reading: "みずをおねがいします。" },
      ],
    };
    expect(shadowScriptHasRequiredMetadata(missingSpeakerLabel)).toBe(false);
  });

  it("summarizes attempt buckets and builds session messages", () => {
    const summary = summarizeShadowAttempts([
      { turnIndex: 0, expectedText: "a", transcript: "a", result: "close", similarity: 1, manualAdvance: false, timestamp: "t" },
      { turnIndex: 1, expectedText: "b", transcript: "x", result: "partial", similarity: 0.6, manualAdvance: false, timestamp: "t" },
      { turnIndex: 2, expectedText: "c", transcript: "y", result: "off", similarity: 0.1, manualAdvance: false, timestamp: "t" },
      { turnIndex: 3, expectedText: "d", transcript: "", result: "skipped", similarity: 0, manualAdvance: true, timestamp: "t" },
    ]);
    expect(summary).toEqual({ close: 1, partial: 1, off: 1, skipped: 1 });

    const messages = buildShadowSessionMessages({
      id: "sc-3",
      scenarioId: "cafe",
      generatedAt: "2026-01-01T00:00:00Z",
      turns: [
        { speaker: "assistant", text: "ご注文は？" },
        { speaker: "user", text: "抹茶ラテをお願いします。" },
      ],
      focusPhrases: [],
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ id: "sc-3-0", role: "assistant", content: "ご注文は？" });
    expect(messages[1]).toMatchObject({ id: "sc-3-1", role: "user", content: "抹茶ラテをお願いします。" });
  });
});
