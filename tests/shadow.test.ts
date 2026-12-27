import { describe, expect, it } from "vitest";
import {
  arabicIntegerToJapaneseReadings,
  buildShadowSessionMessages,
  compareShadowAttempt,
  compareShadowAttemptByKana,
  getShadowPairs,
  normalizeShadowText,
  normalizeShadowToKana,
  shadowScriptHasRequiredMetadata,
  splitIntoMorae,
  summarizeShadowAttempts,
  type ShadowKanaDeps,
} from "@/services/shadow";
import type { DictionaryEntry, JapaneseAnalysis, JapaneseToken } from "@/services/japanese";
import type { ShadowScript } from "@/types";

function makeToken(
  surface: string,
  reading: string | null,
  overrides: Partial<JapaneseToken> = {}
): JapaneseToken {
  return {
    surface,
    base_form: overrides.base_form ?? surface,
    reading,
    pos: overrides.pos ?? "名詞",
    pos_detail: overrides.pos_detail ?? "一般",
    is_japanese: overrides.is_japanese ?? true,
    byte_start: overrides.byte_start ?? 0,
    byte_end: overrides.byte_end ?? surface.length,
    ruby_segments: overrides.ruby_segments ?? [{ text: surface, reading }],
  };
}

function makeAnalysis(text: string, tokens: JapaneseToken[]): JapaneseAnalysis {
  return {
    text,
    hiragana: tokens.map((token) => token.reading ?? token.surface).join(""),
    tokens,
  };
}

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

  it("splits hiragana into morae keeping small combining kana attached", () => {
    expect(splitIntoMorae("きょう")).toEqual(["きょ", "う"]);
    expect(splitIntoMorae("しゃしん")).toEqual(["しゃ", "し", "ん"]);
    expect(splitIntoMorae("にっぽん")).toEqual(["に", "っ", "ぽ", "ん"]);
    expect(splitIntoMorae("ふぁいる")).toEqual(["ふぁ", "い", "る"]);
  });

  it("grades kanji vs kana, homophones, and multi-reading tokens as Pass", async () => {
    const mockAnalyses: Record<string, JapaneseAnalysis> = {
      "予約をしたいです。": makeAnalysis("予約をしたいです。", [
        makeToken("予約", "よやく"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("し", "し", { pos: "動詞", base_form: "する" }),
        makeToken("たい", "たい", { pos: "助動詞" }),
        makeToken("です", "です", { pos: "助動詞" }),
        makeToken("。", "。", { pos: "記号", is_japanese: false }),
      ]),
      "よやくをしたいです": makeAnalysis("よやくをしたいです", [
        makeToken("よやく", "よやく"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("し", "し", { pos: "動詞", base_form: "する" }),
        makeToken("たい", "たい", { pos: "助動詞" }),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
      "音楽を聴く": makeAnalysis("音楽を聴く", [
        makeToken("音楽", "おんがく"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("聴く", "きく", { pos: "動詞" }),
      ]),
      "音楽を聞く": makeAnalysis("音楽を聞く", [
        makeToken("音楽", "おんがく"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("聞く", "きく", { pos: "動詞" }),
      ]),
      "日本へ行きます": makeAnalysis("日本へ行きます", [
        makeToken("日本", "にほん"),
        makeToken("へ", "へ", { pos: "助詞" }),
        makeToken("行き", "いき", { pos: "動詞", base_form: "行く" }),
        makeToken("ます", "ます", { pos: "助動詞" }),
      ]),
      "にほんへいきます": makeAnalysis("にほんへいきます", [
        makeToken("にほん", "にほん"),
        makeToken("へ", "へ", { pos: "助詞" }),
        makeToken("いきます", "いきます"),
      ]),
      "にっぽんへいきます": makeAnalysis("にっぽんへいきます", [
        makeToken("にっぽん", "にっぽん"),
        makeToken("へ", "へ", { pos: "助詞" }),
        makeToken("いきます", "いきます"),
      ]),
      "明日会いましょう": makeAnalysis("明日会いましょう", [
        makeToken("明日", "あした"),
        makeToken("会い", "あい", { pos: "動詞", base_form: "会う" }),
        makeToken("ましょう", "ましょう", { pos: "助動詞" }),
      ]),
      "あすあいましょう": makeAnalysis("あすあいましょう", [
        makeToken("あす", "あす"),
        makeToken("あいましょう", "あいましょう"),
      ]),
      "今日は晴れです": makeAnalysis("今日は晴れです", [
        makeToken("今日", "きょう"),
        makeToken("は", "は", { pos: "助詞" }),
        makeToken("晴れ", "はれ"),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
      "こんにちははれです": makeAnalysis("こんにちははれです", [
        makeToken("こんにち", "こんにち"),
        makeToken("は", "は", { pos: "助詞" }),
        makeToken("はれ", "はれ"),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
      "風が強い": makeAnalysis("風が強い", [
        makeToken("風", "かぜ"),
        makeToken("が", "が", { pos: "助詞" }),
        makeToken("強い", "つよい", { pos: "形容詞" }),
      ]),
      "ふうがつよい": makeAnalysis("ふうがつよい", [
        makeToken("ふう", "ふう"),
        makeToken("が", "が", { pos: "助詞" }),
        makeToken("つよい", "つよい"),
      ]),
    };

    const mockDict: Record<string, DictionaryEntry[]> = {
      日本: [
        {
          id: "1",
          kanji: ["日本"],
          readings: ["にほん", "にっぽん"],
          common: true,
          senses: [],
          source: "jmdict",
        },
      ],
      風: [
        {
          id: "2",
          kanji: ["風"],
          readings: ["かぜ", "ふう"],
          common: true,
          senses: [],
          source: "jmdict",
        },
      ],
    };

    const deps: ShadowKanaDeps = {
      isTauri: () => true,
      analyzeText: async (text) =>
        mockAnalyses[text] ?? makeAnalysis(text, [makeToken(text, normalizeShadowText(text))]),
      lookupDictionary: async (query) => mockDict[query] ?? [],
    };

    // 予約 vs よやく
    const yoyaku = await compareShadowAttemptByKana("予約をしたいです。", "よやくをしたいです", deps);
    expect(yoyaku.result).toBe("close");
    expect(yoyaku.similarity).toBe(1);

    // 聴く vs 聞く
    const kiku = await compareShadowAttemptByKana("音楽を聴く", "音楽を聞く", deps);
    expect(kiku.result).toBe("close");
    expect(kiku.similarity).toBe(1);

    // 日本 = にほん / にっぽん
    const nihon = await compareShadowAttemptByKana("日本へ行きます", "にほんへいきます", deps);
    expect(nihon.result).toBe("close");
    expect(nihon.similarity).toBe(1);

    const nippon = await compareShadowAttemptByKana("日本へ行きます", "にっぽんへいきます", deps);
    expect(nippon.result).toBe("close");
    expect(nippon.similarity).toBe(1);

    // 明日 = あした / あす
    const asu = await compareShadowAttemptByKana("明日会いましょう", "あすあいましょう", deps);
    expect(asu.result).toBe("close");
    expect(asu.similarity).toBe(1);

    // 今日 = きょう / こんにち
    const konnichi = await compareShadowAttemptByKana("今日は晴れです", "こんにちははれです", deps);
    expect(konnichi.result).toBe("close");
    expect(konnichi.similarity).toBe(1);

    // JMdict-sourced alternate reading (風 -> ふう)
    const kazeFuu = await compareShadowAttemptByKana("風が強い", "ふうがつよい", deps);
    expect(kazeFuu.result).toBe("close");
    expect(kazeFuu.similarity).toBe(1);

    // normalizeShadowToKana uses analyzer when available
    expect(await normalizeShadowToKana("予約をしたいです。", deps)).toBe("よやくをしたいです");
  });

  it("falls back safely to katakanaToHiragana outside Tauri or on analyzer error", async () => {
    const outsideTauri = await compareShadowAttemptByKana("コーヒーをください。", "こーひーをください", {
      isTauri: () => false,
    });
    expect(outsideTauri.result).toBe("close");
    expect(outsideTauri.similarity).toBe(1);

    const failingDeps: ShadowKanaDeps = {
      isTauri: () => true,
      analyzeText: async () => {
        throw new Error("Tauri IPC unavailable");
      },
    };
    const recovered = await compareShadowAttemptByKana("コーヒーをください。", "こーひーをください", failingDeps);
    expect(recovered.result).toBe("close");
    expect(recovered.similarity).toBe(1);
    expect(await normalizeShadowToKana("コーヒー！", failingDeps)).toBe("こーひー");
  });

  it("matches Arabic numerals against kanji/kana readings in Shadow grading", async () => {
    expect(arabicIntegerToJapaneseReadings("100")).toContain("ひゃく");
    expect(arabicIntegerToJapaneseReadings("３００")).toContain("さんびゃく");
    expect(arabicIntegerToJapaneseReadings("600")).toContain("ろっぴゃく");
    expect(arabicIntegerToJapaneseReadings("800")).toContain("はっぴゃく");
    expect(arabicIntegerToJapaneseReadings("1500")).toContain("せんごひゃく");
    expect(arabicIntegerToJapaneseReadings("1", "つ")).toContain("ひと");
    expect(arabicIntegerToJapaneseReadings("0")).toEqual(["ぜろ", "れい"]);
    expect(arabicIntegerToJapaneseReadings("abc")).toEqual([]);

    const mockAnalyses: Record<string, JapaneseAnalysis> = {
      "お茶、1つ、100円です": makeAnalysis("お茶、1つ、100円です", [
        makeToken("お", "お", { pos: "接頭詞" }),
        makeToken("茶", "ちゃ"),
        makeToken("、", "、", { pos: "記号", is_japanese: false }),
        makeToken("1", null, { is_japanese: false }),
        makeToken("つ", "つ"),
        makeToken("、", "、", { pos: "記号", is_japanese: false }),
        makeToken("100", null, { is_japanese: false }),
        makeToken("円", "えん"),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
      "お茶、一つ、百円です": makeAnalysis("お茶、一つ、百円です", [
        makeToken("お", "お", { pos: "接頭詞" }),
        makeToken("茶", "ちゃ"),
        makeToken("、", "、", { pos: "記号", is_japanese: false }),
        makeToken("一つ", "ひとつ"),
        makeToken("、", "、", { pos: "記号", is_japanese: false }),
        makeToken("百", "ひゃく"),
        makeToken("円", "えん"),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
      "お茶、ありがとう。": makeAnalysis("お茶、ありがとう。", [
        makeToken("お", "お", { pos: "接頭詞" }),
        makeToken("茶", "ちゃ"),
        makeToken("、", "、", { pos: "記号", is_japanese: false }),
        makeToken("ありがとう", "ありがとう"),
        makeToken("。", "。", { pos: "記号", is_japanese: false }),
      ]),
    };

    const deps: ShadowKanaDeps = {
      isTauri: () => true,
      analyzeText: async (text) =>
        mockAnalyses[text] ?? makeAnalysis(text, [makeToken(text, normalizeShadowText(text))]),
      lookupDictionary: async () => [],
    };

    const kanjiMatch = await compareShadowAttemptByKana(
      "お茶、1つ、100円です",
      "お茶、一つ、百円です",
      deps
    );
    expect(kanjiMatch.result).toBe("close");
    expect(kanjiMatch.similarity).toBe(1);

    const kanaMatch = await compareShadowAttemptByKana(
      "お茶、1つ、100円です",
      "おちゃひとつひゃくえんです",
      deps
    );
    expect(kanaMatch.result).toBe("close");
    expect(kanaMatch.similarity).toBe(1);

    const wrongLine = await compareShadowAttemptByKana(
      "お茶、1つ、100円です",
      "お茶、ありがとう。",
      deps
    );
    expect(wrongLine.result).toBe("off");
  });
});
