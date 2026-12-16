import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/i18n";
import { FeedbackContent } from "@/components/feedback/FeedbackContent";
import { JapaneseText } from "@/components/japanese/JapaneseText";
import { getShowFurigana, setShowFurigana } from "@/services/app-config";
import {
  DICTIONARY_AI_DISCLAIMER_VI,
  MAX_DICTIONARY_TRANSLATION_SENSES,
  buildDictionaryGlossTranslationPayload,
  translateDictionaryEntryToVietnamese,
} from "@/services/dictionary-translation";
import {
  isBareKanaQuery,
  lookupJapaneseDictionary,
  type DictionaryEntry,
  type JapaneseToken,
} from "@/services/japanese";
import {
  getTokenLookupParams,
  isClickableDictionaryToken,
  shouldRenderRubyForToken,
} from "@/lib/japanese-text";
import {
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
} from "@/services/claude";
import { installMockBrowserStorage } from "./helpers/browser-env";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const cacheMap = new Map<string, string[]>();
vi.mock("@/services/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/storage")>();
  return {
    ...actual,
    getCachedDictionaryGlosses: vi.fn(async (entryId: string, language: string, model: string) => {
      return cacheMap.get(`${entryId}::${language}::${model}`) ?? null;
    }),
    saveCachedDictionaryGlosses: vi.fn(
      async (entryId: string, language: string, model: string, glosses: string[]) => {
        cacheMap.set(`${entryId}::${language}::${model}`, glosses);
      }
    ),
  };
});

function makeEntryWithFiveSenses(): DictionaryEntry {
  return {
    id: "1358280",
    kanji: ["食べる"],
    readings: ["たべる"],
    common: true,
    source: "jmdict-eng-common",
    senses: [
      { pos: ["v1", "vt"], glosses: ["to eat"], misc: [], examples: [] },
      { pos: ["v1", "vt"], glosses: ["to live on", "to subsist on"], misc: [], examples: [] },
      { pos: ["v1", "vt"], glosses: ["to consume"], misc: [], examples: [] },
      { pos: ["v1", "vt"], glosses: ["fourth sense should not be sent"], misc: [], examples: [] },
      { pos: ["v1", "vt"], glosses: ["fifth sense should not be sent"], misc: [], examples: [] },
    ],
  };
}

describe("Phase 3.1.2 — Furigana, dictionary lookup, and Vietnamese gloss translation", () => {
  afterEach(() => {
    cacheMap.clear();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults furigana display to ON and persists toggles cleanly", () => {
    installMockBrowserStorage();
    expect(getShowFurigana()).toBe(true);
    setShowFurigana(false);
    expect(getShowFurigana()).toBe(false);
    setShowFurigana(true);
    expect(getShowFurigana()).toBe(true);
  });

  it("never renders furigana or dictionary links for non-Japanese tokens (Latin/numbers/symbols)", () => {
    const latinToken: JapaneseToken = {
      surface: "N5",
      base_form: "N5",
      reading: null,
      pos: "名詞",
      pos_detail: "固有名詞",
      is_japanese: false,
      byte_start: 0,
      byte_end: 2,
      ruby_segments: [{ text: "N5", reading: null }],
    };
    const symbolToken: JapaneseToken = {
      surface: "。",
      base_form: "。",
      reading: null,
      pos: "記号",
      pos_detail: "句点",
      is_japanese: true,
      byte_start: 2,
      byte_end: 5,
      ruby_segments: [{ text: "。", reading: null }],
    };
    const kanjiToken: JapaneseToken = {
      surface: "一人",
      base_form: "一人",
      reading: "ひとり",
      pos: "名詞",
      pos_detail: "数",
      is_japanese: true,
      byte_start: 5,
      byte_end: 11,
      ruby_segments: [{ text: "一人", reading: "ひとり" }],
    };

    expect(isClickableDictionaryToken(latinToken)).toBe(false);
    expect(isClickableDictionaryToken(symbolToken)).toBe(false);
    expect(isClickableDictionaryToken(kanjiToken)).toBe(true);

    // Non-Japanese token never renders <ruby> furigana
    expect(shouldRenderRubyForToken(latinToken, true)).toBe(false);
    // Kanji token renders <ruby> only when showFurigana=true
    expect(shouldRenderRubyForToken(kanjiToken, true)).toBe(true);
    expect(shouldRenderRubyForToken(kanjiToken, false)).toBe(false);
  });

  it("omits readingHint for bare kana queries so JMdict returns all matching homographs", async () => {
    expect(isBareKanaQuery("とる")).toBe(true);
    expect(isBareKanaQuery("コーヒー")).toBe(true);
    expect(isBareKanaQuery("食べる")).toBe(false);
    expect(isBareKanaQuery("N5")).toBe(false);

    const bareKanaToken: JapaneseToken = {
      surface: "はし",
      base_form: "はし",
      reading: "はし",
      pos: "名詞",
      pos_detail: "一般",
      is_japanese: true,
      byte_start: 0,
      byte_end: 6,
      ruby_segments: [{ text: "はし", reading: null }],
    };
    expect(getTokenLookupParams(bareKanaToken)).toEqual({
      query: "はし",
      readingHint: null,
    });

    invokeMock.mockResolvedValueOnce([]);
    await lookupJapaneseDictionary("はし", { readingHint: "はし", limit: 12 });
    expect(invokeMock).toHaveBeenCalledWith("lookup_japanese_dictionary", {
      query: "はし",
      readingHint: null,
      limit: 12,
    });
  });

  it("caps Vietnamese translation payload to at most 3 senses without a note field and caches by (entry_id, language, model)", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const entry = makeEntryWithFiveSenses();
    const payload = buildDictionaryGlossTranslationPayload(entry);
    expect(payload.senses).toHaveLength(MAX_DICTIONARY_TRANSLATION_SENSES);
    expect("note" in payload).toBe(false);
    expect(DICTIONARY_AI_DISCLAIMER_VI).toBe("AI dịch, có thể sai");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  senses: ["ăn", "sống bằng, kiếm sống", "tiêu thụ"],
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    // 1st call: cache miss -> calls LLM with temperature=0 and at most 3 senses
    const first = await translateDictionaryEntryToVietnamese(entry);
    expect(first.fromCache).toBe(false);
    expect(first.model).toBe("local:gemma4:e2b");
    expect(first.glosses).toEqual(["ăn", "sống bằng, kiếm sống", "tiêu thụ"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const reqBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(reqBody.temperature).toBe(0);
    const sentPayload = JSON.parse(reqBody.messages[1].content);
    expect(sentPayload.senses).toHaveLength(3);
    expect(sentPayload.note).toBeUndefined();

    // 2nd call with same model -> cache hit, 0 extra LLM requests
    const second = await translateDictionaryEntryToVietnamese(entry);
    expect(second.fromCache).toBe(true);
    expect(second.glosses).toEqual(first.glosses);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Switching model invalidates cache key (entry_id, language, model) -> fetches fresh translation
    setLocalModel("gemma4:e4b");
    const third = await translateDictionaryEntryToVietnamese(entry);
    expect(third.fromCache).toBe(false);
    expect(third.model).toBe("local:gemma4:e4b");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("lazy-mounts WordLookupDialog in JapaneseText and renders FeedbackContent topics pills, disclaimer, and ASR badge", () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_app_locale", "en");

    // JapaneseText without click must not mount any WordLookupDialog markup
    const textHtml = renderToStaticMarkup(
      createElement(JapaneseText, { text: "日本語のテスト", showFurigana: true, interactive: true })
    );
    expect(textHtml).toContain("日本語のテスト");
    expect(textHtml).not.toContain('role="dialog"');

    // FeedbackContent renders topics_covered as ul/li with sr-only comma separator, AI disclaimer, and possible_asr_error badge
    const feedbackHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(FeedbackContent, {
          feedback: {
            grammar_points: [
              {
                issue: "橋を食べました",
                correction: "箸を使いました",
                explanation: "Possible speech recognition mismatch.",
                possible_asr_error: true,
              },
            ],
            vocabulary: [],
            fluency_notes: ["Good pacing."],
            summary: {
              topics_covered: ["weather", "weekend plans", "movies"],
              performance_rating: "good",
              next_session_hint: "Keep practicing!",
            },
          },
          variant: "cards",
        })
      )
    );

    expect(feedbackHtml).toContain("<ul");
    expect(feedbackHtml).toContain("<li");
    expect(feedbackHtml).toContain('<span class="sr-only">, </span>');
    expect(feedbackHtml).toContain("AI feedback may contain mistakes");
    expect(feedbackHtml).toContain("Possible mic/recognition error");
    expect(feedbackHtml).toContain("ふりがな");
  });
});
