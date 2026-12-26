import { describe, expect, it } from "vitest";
import type { ScenarioPhrase } from "@/data/scenario-phrases";
import {
  DEFAULT_MAX_CONVERSATION_HINTS,
  getConversationHintsForScenario,
} from "@/lib/conversation-hints";

function makePhrase(
  id: string,
  ja: string,
  reviewed: boolean,
  situation = "test situation"
): ScenarioPhrase {
  return {
    id,
    ja,
    gloss: { en: `EN ${id}`, es: `ES ${id}` },
    situation,
    reviewed,
  };
}

describe("getConversationHintsForScenario", () => {
  it("filters by scenario id and returns at most 5 reviewed phrases", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      restaurant: [
        makePhrase("r1", "お水を一つください。", true, "order water"),
        makePhrase("r2", "おすすめは何ですか。", true, "ask recommendation"),
        makePhrase("r3", "メニューを見せてください。", true, "ask for menu"),
        makePhrase("r4", "これを一つお願いします。", true, "order dish"),
        makePhrase("r5", "お会計をお願いします。", true, "ask for bill"),
        makePhrase("r6", "とてもおいしかったです。", true, "compliment food"),
      ],
      intro: [makePhrase("i1", "はじめまして。", true, "greet")],
    };

    const hints = getConversationHintsForScenario("restaurant", { phraseBank });
    expect(hints).toHaveLength(DEFAULT_MAX_CONVERSATION_HINTS);
    expect(hints.map((h) => h.id)).toEqual(["r1", "r2", "r3", "r4", "r5"]);

    const capped = getConversationHintsForScenario("restaurant", {
      phraseBank,
      limit: 10,
    });
    expect(capped).toHaveLength(5);

    const limited = getConversationHintsForScenario("restaurant", {
      phraseBank,
      limit: 2,
    });
    expect(limited.map((h) => h.id)).toEqual(["r1", "r2"]);
  });

  it("skips all phrases with reviewed: false while returning reviewed entries from the built-in bank", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      weather: [
        makePhrase("w1", "今日はいい天気ですね。", false),
        makePhrase("w2", "今日はちょっと寒いですね。", true),
        makePhrase("w3", "雨が降りそうですね。", false),
      ],
    };

    const hints = getConversationHintsForScenario("weather", { phraseBank });
    expect(hints.map((h) => h.id)).toEqual(["w2"]);

    // Built-in entries in SCENARIO_PHRASES are reviewed and capped at 5
    const restaurantHints = getConversationHintsForScenario("restaurant");
    expect(restaurantHints).toHaveLength(DEFAULT_MAX_CONVERSATION_HINTS);
    expect(restaurantHints[0]?.id).toBe("restaurant-01");
  });

  it("deduplicates entries with identical ids or identical Japanese text", () => {
    const phraseBank: Record<string, ScenarioPhrase[]> = {
      convenience: [
        makePhrase("c1", "袋は大丈夫です。", true),
        makePhrase("c1", "別の文章です。", true),
        makePhrase("c2", "  袋は大丈夫です。 ", true),
        makePhrase("c3", "カードで払えますか。", true),
      ],
    };

    const hints = getConversationHintsForScenario("convenience", { phraseBank });
    expect(hints.map((h) => h.id)).toEqual(["c1", "c3"]);
  });

  it("returns an empty array without throwing for missing, empty, or invalid inputs", () => {
    expect(getConversationHintsForScenario("non-existent-scenario")).toEqual([]);
    expect(getConversationHintsForScenario("")).toEqual([]);
    expect(getConversationHintsForScenario("   ")).toEqual([]);
    expect(getConversationHintsForScenario(null)).toEqual([]);
    expect(getConversationHintsForScenario(undefined)).toEqual([]);
    expect(getConversationHintsForScenario("toString")).toEqual([]);
    expect(getConversationHintsForScenario("restaurant", { phraseBank: {} })).toEqual([]);
    expect(
      getConversationHintsForScenario("restaurant", {
        phraseBank: { restaurant: [makePhrase("r1", "お水を一つください。", true)] },
        limit: 0,
      })
    ).toEqual([]);
    expect(
      getConversationHintsForScenario("restaurant", {
        phraseBank: { restaurant: [makePhrase("r1", "お水を一つください。", true)] },
        limit: Number.NaN,
      })
    ).toEqual([]);
  });
});
