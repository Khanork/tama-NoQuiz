import {
  analyzeJapaneseText,
  hasKanji,
  isTauriRuntime,
  type JapaneseAnalysis,
  type JapaneseToken,
} from "@/services/japanese";
import { formatLocalDate } from "@/services/local-date";
import { calculateSM2, inferVocabRepetitions } from "@/services/srs";
import { katakanaToHiragana } from "@/services/shadow";
import type { VocabItem } from "@/types";

export type VocabularyUsageSource = "assistant" | "user";

export interface VocabMatchingDeps {
  analyzeText?: (text: string) => Promise<JapaneseAnalysis>;
  isTauri?: () => boolean;
}

export interface VocabUsageUpdate {
  item: VocabItem;
  updates: Partial<VocabItem>;
  creditedDueReview: boolean;
}

const KANJI_CHAR_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005-\u3007]/;
const INFLECTABLE_ENDING_REGEX = /[るうくぐすつぬぶむい]$/;
const MAX_MULTI_TOKEN_SPAN = 6;

function normalizeKana(text: string): string {
  return katakanaToHiragana(text.trim());
}

/**
 * Check whether a vocabulary item is currently due for SRS review.
 */
export function isVocabItemDue(item: Pick<VocabItem, "next_review">, now: Date = new Date()): boolean {
  if (!item.next_review) {
    return false;
  }
  return item.next_review <= formatLocalDate(now);
}

/**
 * Build the storage update payload for a matched vocabulary item.
 * - Assistant turns increment `times_seen_in_conversation`.
 * - User turns increment `times_seen_in_conversation` AND, if the item is due
 *   for review, credit an SM-2 "good" recall so the learner's active production
 *   counts toward SRS progression.
 */
export function buildVocabUsageUpdate(
  item: VocabItem,
  source: VocabularyUsageSource = "assistant",
  now: Date = new Date()
): VocabUsageUpdate {
  const baseUpdates: Partial<VocabItem> = {
    times_seen_in_conversation: item.times_seen_in_conversation + 1,
  };

  if (source === "user" && isVocabItemDue(item, now)) {
    const srsUpdate = calculateSM2(
      "good",
      item.interval,
      item.ease_factor,
      item.times_reviewed,
      inferVocabRepetitions(item),
      now
    );
    return {
      item,
      updates: {
        ...baseUpdates,
        ...srsUpdate,
      },
      creditedDueReview: true,
    };
  }

  return {
    item,
    updates: baseUpdates,
    creditedDueReview: false,
  };
}

/**
 * Token-boundary morphological matching against Lindera/IPADIC tokens.
 * Matches:
 * - Single-token exact surface or base_form/lemma (e.g. `食べる` <-> `食べました`, `食べない`, `食べて`)
 * - Contiguous multi-token spans on exact token boundaries, with optional lemma on the final token
 *   (e.g. `勉強する` <-> `勉強しました`, `気をつける` <-> `気をつけました`)
 * - Kana-only token/span reading match for words with readings >= 2 chars (e.g. `予約` / `よやく` <-> `よやく`)
 *
 * Strictly respects token boundaries so short words like `中` do NOT match inside `途中`,
 * and `日` does NOT match inside `今日`.
 */
export function matchVocabularyWithTokens(
  tokens: JapaneseToken[],
  vocabulary: VocabItem[]
): VocabItem[] {
  if (tokens.length === 0 || vocabulary.length === 0) {
    return [];
  }

  const contentTokens = tokens.filter((token) => token.pos !== "記号" && token.surface.trim().length > 0);
  if (contentTokens.length === 0) {
    return [];
  }

  const exactForms = new Set<string>();
  const kanaForms = new Set<string>();

  for (let start = 0; start < contentTokens.length; start += 1) {
    const first = contentTokens[start];
    exactForms.add(first.surface);
    if (first.base_form) {
      exactForms.add(first.base_form);
    }
    if (!hasKanji(first.surface)) {
      const hira = normalizeKana(first.surface);
      if (hira.length >= 2) {
        kanaForms.add(hira);
      }
    }

    let surfacePrefix = first.surface;
    let kanaOnlySpan = !hasKanji(first.surface);
    const maxEnd = Math.min(contentTokens.length, start + MAX_MULTI_TOKEN_SPAN);

    for (let end = start + 1; end < maxEnd; end += 1) {
      const prev = contentTokens[end - 1];
      const curr = contentTokens[end];
      // Require contiguous tokens (no skipped punctuation or gaps) when byte offsets are populated.
      if (prev.byte_end > 0 && curr.byte_start > 0 && prev.byte_end !== curr.byte_start) {
        break;
      }

      const withBaseForm = surfacePrefix + (curr.base_form || curr.surface);
      exactForms.add(withBaseForm);

      surfacePrefix += curr.surface;
      exactForms.add(surfacePrefix);

      if (kanaOnlySpan && !hasKanji(curr.surface)) {
        const hiraSpan = normalizeKana(surfacePrefix);
        if (hiraSpan.length >= 2) {
          kanaForms.add(hiraSpan);
        }
      } else {
        kanaOnlySpan = false;
      }
    }
  }

  const matched: VocabItem[] = [];
  for (const item of vocabulary) {
    const word = item.word.trim();
    if (!word) continue;

    if (exactForms.has(word)) {
      matched.push(item);
      continue;
    }

    const reading = normalizeKana(item.reading || "");
    if (reading.length >= 2 && kanaForms.has(reading)) {
      matched.push(item);
    }
  }

  return matched;
}

/**
 * Deterministic fallback matcher when Lindera morphological analysis is unavailable
 * (e.g. non-Tauri browser/unit-test environments).
 * - Rejects single-character kanji inside larger kanji compounds (`中` in `途中`, `日` in `今日`).
 * - Supports basic inflected stem matching for multi-character kanji+okurigana verbs/adjectives
 *   (e.g. `食べる` -> stem `食べ` matches `食べました`, `食べない`, `食べて`).
 */
export function matchVocabularyFallback(text: string, vocabulary: VocabItem[]): VocabItem[] {
  if (!text.trim() || vocabulary.length === 0) {
    return [];
  }

  const normalizedText = normalizeKana(text);
  const matched: VocabItem[] = [];

  for (const item of vocabulary) {
    const word = item.word.trim();
    if (!word) continue;

    if (word.length === 1) {
      if (matchesSingleCharWithBoundary(text, word)) {
        matched.push(item);
      }
      continue;
    }

    if (text.includes(word)) {
      matched.push(item);
      continue;
    }

    // Stem fallback for conjugated verbs/adjectives with kanji + okurigana (e.g. 食べる -> 食べ)
    if (hasKanji(word) && INFLECTABLE_ENDING_REGEX.test(word) && word.length >= 3) {
      const stem = word.slice(0, -1);
      if (stem.length >= 2 && text.includes(stem)) {
        matched.push(item);
        continue;
      }
    }

    // Kana reading fallback for non-trivial readings
    const reading = normalizeKana(item.reading || "");
    if (reading.length >= 3 && normalizedText.includes(reading)) {
      matched.push(item);
    }
  }

  return matched;
}

function matchesSingleCharWithBoundary(text: string, singleChar: string): boolean {
  const chars = Array.from(text);
  const targetIsKanji = KANJI_CHAR_REGEX.test(singleChar);

  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] !== singleChar) continue;

    const prev = i > 0 ? chars[i - 1] : "";
    const next = i + 1 < chars.length ? chars[i + 1] : "";

    if (targetIsKanji) {
      // Do not match a single kanji embedded inside a kanji compound (e.g. 途中, 今日).
      const prevIsKanji = prev ? KANJI_CHAR_REGEX.test(prev) : false;
      const nextIsKanji = next ? KANJI_CHAR_REGEX.test(next) : false;
      if (!prevIsKanji && !nextIsKanji) {
        return true;
      }
    } else {
      // For a single non-kanji character, require whitespace/punctuation boundaries.
      const isBoundary = (c: string) => !c || /[\s\u3000。、！？!?,.・「」『』（）()]/.test(c);
      if (isBoundary(prev) && isBoundary(next)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Match vocabulary items present in `text` using Lindera morphological analysis
 * when available, with a safe deterministic fallback outside Tauri.
 */
export async function matchVocabularyInText(
  text: string,
  vocabulary: VocabItem[],
  deps?: VocabMatchingDeps
): Promise<VocabItem[]> {
  if (!text.trim() || vocabulary.length === 0) {
    return [];
  }

  const checkTauri = deps?.isTauri ?? isTauriRuntime;
  const analyzeFn = deps?.analyzeText ?? (checkTauri() ? analyzeJapaneseText : null);

  if (!analyzeFn) {
    return matchVocabularyFallback(text, vocabulary);
  }

  try {
    const analysis = await analyzeFn(text);
    if (analysis.tokens.length === 0) {
      return matchVocabularyFallback(text, vocabulary);
    }
    return matchVocabularyWithTokens(analysis.tokens, vocabulary);
  } catch {
    return matchVocabularyFallback(text, vocabulary);
  }
}
