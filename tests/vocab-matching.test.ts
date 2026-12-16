import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildVocabUsageUpdate,
  isVocabItemDue,
  matchVocabularyFallback,
  matchVocabularyInText,
  matchVocabularyWithTokens,
} from "@/lib/vocab-matching";
import type { JapaneseAnalysis, JapaneseToken } from "@/services/japanese";
import type { VocabItem } from "@/types";

const mockGetVocabulary = vi.fn<() => Promise<VocabItem[]>>();
const mockUpdateVocabItem = vi.fn<
  (id: string, updates: Partial<VocabItem>) => Promise<VocabItem | null>
>();

vi.mock("@/services/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/storage")>();
  return {
    ...actual,
    getVocabulary: (...args: Parameters<typeof actual.getVocabulary>) =>
      mockGetVocabulary(...args),
    updateVocabItem: (...args: Parameters<typeof actual.updateVocabItem>) =>
      mockUpdateVocabItem(...args),
  };
});

import { trackVocabularyUsage } from "@/services/tools";

function makeVocab(overrides: Partial<VocabItem> & { id: string; word: string }): VocabItem {
  return {
    reading: overrides.reading ?? "",
    meaning: overrides.meaning ?? "test",
    example: overrides.example ?? "",
    source_session: overrides.source_session ?? "2026-01-01",
    interval: overrides.interval ?? 1,
    ease_factor: overrides.ease_factor ?? 2.5,
    next_review: overrides.next_review ?? "2026-01-01",
    times_seen_in_conversation: overrides.times_seen_in_conversation ?? 0,
    times_reviewed: overrides.times_reviewed ?? 0,
    repetitions: overrides.repetitions ?? 0,
    ...overrides,
  };
}

function makeToken(
  surface: string,
  base_form: string,
  overrides: Partial<JapaneseToken> = {}
): JapaneseToken {
  return {
    surface,
    base_form,
    reading: overrides.reading ?? surface,
    pos: overrides.pos ?? "名詞",
    pos_detail: overrides.pos_detail ?? "一般",
    is_japanese: overrides.is_japanese ?? true,
    byte_start: overrides.byte_start ?? 0,
    byte_end: overrides.byte_end ?? 0,
    ruby_segments: overrides.ruby_segments ?? [{ text: surface, reading: null }],
  };
}

function makeAnalysis(text: string, tokens: JapaneseToken[]): JapaneseAnalysis {
  return {
    text,
    hiragana: tokens.map((t) => t.reading ?? t.surface).join(""),
    tokens,
  };
}

describe("vocab-matching & trackVocabularyUsage", () => {
  beforeEach(() => {
    mockGetVocabulary.mockReset();
    mockUpdateVocabItem.mockReset();
    mockUpdateVocabItem.mockResolvedValue(null);
  });

  it("matches conjugated verbs via base_form (食べる <-> 食べました / 食べない / 食べて)", async () => {
    const vocab = [makeVocab({ id: "v1", word: "食べる", reading: "たべる" })];

    const analyses: Record<string, JapaneseAnalysis> = {
      "ラーメンを食べました。": makeAnalysis("ラーメンを食べました。", [
        makeToken("ラーメン", "ラーメン"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("食べ", "食べる", { pos: "動詞" }),
        makeToken("まし", "ます", { pos: "助動詞" }),
        makeToken("た", "た", { pos: "助動詞" }),
        makeToken("。", "。", { pos: "記号", is_japanese: false }),
      ]),
      "朝ごはんを食べない。": makeAnalysis("朝ごはんを食べない。", [
        makeToken("朝ごはん", "朝ごはん"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("食べ", "食べる", { pos: "動詞" }),
        makeToken("ない", "ない", { pos: "助動詞" }),
      ]),
      "寿司を食べてみたいです。": makeAnalysis("寿司を食べてみたいです。", [
        makeToken("寿司", "寿司"),
        makeToken("を", "を", { pos: "助詞" }),
        makeToken("食べ", "食べる", { pos: "動詞" }),
        makeToken("て", "て", { pos: "助詞" }),
        makeToken("み", "みる", { pos: "動詞" }),
        makeToken("たい", "たい", { pos: "助動詞" }),
        makeToken("です", "です", { pos: "助動詞" }),
      ]),
    };

    const deps = {
      isTauri: () => true,
      analyzeText: async (text: string) => analyses[text],
    };

    for (const sentence of Object.keys(analyses)) {
      const matched = await matchVocabularyInText(sentence, vocab, deps);
      expect(matched.map((v) => v.word)).toEqual(["食べる"]);
    }
  });

  it("does NOT falsely match short words inside compounds (中 in 途中, 日 in 今日)", async () => {
    const vocab = [
      makeVocab({ id: "v-naka", word: "中", reading: "なか" }),
      makeVocab({ id: "v-hi", word: "日", reading: "ひ" }),
    ];

    const analysis = makeAnalysis("今日、途中で雨が降りました。", [
      makeToken("今日", "今日"),
      makeToken("、", "、", { pos: "記号", is_japanese: false }),
      makeToken("途中", "途中"),
      makeToken("で", "で", { pos: "助詞" }),
      makeToken("雨", "雨"),
      makeToken("が", "が", { pos: "助詞" }),
      makeToken("降り", "降る", { pos: "動詞" }),
      makeToken("まし", "ます", { pos: "助動詞" }),
      makeToken("た", "た", { pos: "助動詞" }),
    ]);

    const matched = await matchVocabularyInText("今日、途中で雨が降りました。", vocab, {
      isTauri: () => true,
      analyzeText: async () => analysis,
    });
    expect(matched).toEqual([]);

    // Deterministic fallback outside Tauri also rejects 中 in 途中 and 日 in 今日
    const fallbackMatched = matchVocabularyFallback("今日、途中で雨が降りました。", vocab);
    expect(fallbackMatched).toEqual([]);

    // Standalone 中 (e.g. 箱の中) DOES match
    const standaloneFallback = matchVocabularyFallback("箱の中にあります。", vocab);
    expect(standaloneFallback.map((v) => v.word)).toEqual(["中"]);
  });

  it("matches multi-token compound verbs on token boundaries (勉強する <-> 勉強しました)", () => {
    const vocab = [makeVocab({ id: "v-study", word: "勉強する", reading: "べんきょうする" })];
    const tokens = [
      makeToken("日本語", "日本語", { byte_start: 0, byte_end: 9 }),
      makeToken("を", "を", { pos: "助詞", byte_start: 9, byte_end: 12 }),
      makeToken("勉強", "勉強", { pos: "名詞", byte_start: 12, byte_end: 18 }),
      makeToken("し", "する", { pos: "動詞", byte_start: 18, byte_end: 21 }),
      makeToken("まし", "ます", { pos: "助動詞", byte_start: 21, byte_end: 27 }),
      makeToken("た", "た", { pos: "助動詞", byte_start: 27, byte_end: 30 }),
    ];

    const matched = matchVocabularyWithTokens(tokens, vocab);
    expect(matched.map((v) => v.word)).toEqual(["勉強する"]);
  });

  it("credits SRS review when the learner uses a due word in conversation", async () => {
    const fixedNow = new Date(2026, 4, 15, 12, 0, 0); // 2026-05-15
    const dueItem = makeVocab({
      id: "v-due",
      word: "食べる",
      reading: "たべる",
      interval: 1,
      ease_factor: 2.5,
      next_review: "2026-05-15",
      times_seen_in_conversation: 2,
      times_reviewed: 0,
      repetitions: 0,
    });
    const futureItem = makeVocab({
      id: "v-future",
      word: "飲む",
      reading: "のむ",
      interval: 6,
      ease_factor: 2.5,
      next_review: "2026-05-25",
      times_seen_in_conversation: 1,
      times_reviewed: 2,
      repetitions: 2,
    });

    expect(isVocabItemDue(dueItem, fixedNow)).toBe(true);
    expect(isVocabItemDue(futureItem, fixedNow)).toBe(false);

    mockGetVocabulary.mockResolvedValue([dueItem, futureItem]);

    const analysis = makeAnalysis("寿司を食べてお茶を飲みました。", [
      makeToken("寿司", "寿司"),
      makeToken("を", "を", { pos: "助詞" }),
      makeToken("食べ", "食べる", { pos: "動詞" }),
      makeToken("て", "て", { pos: "助詞" }),
      makeToken("お茶", "お茶"),
      makeToken("を", "を", { pos: "助詞" }),
      makeToken("飲み", "飲む", { pos: "動詞" }),
      makeToken("まし", "ます", { pos: "助動詞" }),
      makeToken("た", "た", { pos: "助動詞" }),
    ]);

    const matched = await trackVocabularyUsage("寿司を食べてお茶を飲みました。", {
      source: "user",
      now: fixedNow,
      deps: {
        isTauri: () => true,
        analyzeText: async () => analysis,
      },
    });

    expect(matched).toEqual(["食べる", "飲む"]);
    expect(mockUpdateVocabItem).toHaveBeenCalledTimes(2);

    // Due item gets times_seen_in_conversation incremented AND SM-2 "good" credit
    expect(mockUpdateVocabItem).toHaveBeenNthCalledWith(
      1,
      "v-due",
      expect.objectContaining({
        times_seen_in_conversation: 3,
        times_reviewed: 1,
        repetitions: 1,
        interval: 3,
        next_review: "2026-05-18",
      })
    );

    // Non-due item only gets times_seen_in_conversation incremented
    expect(mockUpdateVocabItem).toHaveBeenNthCalledWith(2, "v-future", {
      times_seen_in_conversation: 2,
    });
  });

  it("only increments times_seen_in_conversation on assistant turns even when due", () => {
    const fixedNow = new Date(2026, 4, 15, 12, 0, 0);
    const dueItem = makeVocab({
      id: "v-due",
      word: "食べる",
      next_review: "2026-05-10",
      times_seen_in_conversation: 0,
      times_reviewed: 0,
      repetitions: 0,
    });

    const result = buildVocabUsageUpdate(dueItem, "assistant", fixedNow);
    expect(result.creditedDueReview).toBe(false);
    expect(result.updates).toEqual({ times_seen_in_conversation: 1 });
  });

  it("falls back safely outside Tauri runtime", async () => {
    const vocab = [
      makeVocab({ id: "v1", word: "食べる", reading: "たべる" }),
      makeVocab({ id: "v2", word: "中", reading: "なか" }),
    ];

    const matched = await matchVocabularyInText("途中でラーメンを食べました。", vocab, {
      isTauri: () => false,
    });
    expect(matched.map((v) => v.word)).toEqual(["食べる"]);
  });
});
