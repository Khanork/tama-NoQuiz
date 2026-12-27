import {
  analyzeJapaneseText,
  hasKanji,
  isTauriRuntime,
  lookupJapaneseDictionary,
  type DictionaryEntry,
  type JapaneseAnalysis,
  type JapaneseToken,
} from "@/services/japanese";
import type { Message, ShadowAttempt, ShadowAttemptResult, ShadowScript, ShadowTurn } from "@/types";

export interface ShadowPair {
  assistant: ShadowTurn;
  user: ShadowTurn;
}

export interface ShadowComparison {
  normalizedExpected: string;
  normalizedTranscript: string;
  similarity: number;
  result: Exclude<ShadowAttemptResult, "skipped">;
}

export interface ShadowAttemptSummary {
  close: number;
  partial: number;
  off: number;
  skipped: number;
}

export interface ShadowKanaDeps {
  analyzeText?: (text: string) => Promise<JapaneseAnalysis>;
  lookupDictionary?: (
    query: string,
    options?: { readingHint?: string; limit?: number }
  ) => Promise<DictionaryEntry[]>;
  isTauri?: () => boolean;
}

function hasReadableHiragana(text: string | undefined): boolean {
  return typeof text === "string" && text.trim().length > 0;
}

function hasSpeakerLabel(label: string | undefined): boolean {
  return typeof label === "string" && label.trim().length > 0;
}

const JAPANESE_PUNCTUATION_REGEX = /[\s\u3000。、！？!?,.・「」『』（）()\-[\]{}:;~〜…]/gu;
const COMBINING_SMALL_KANA = new Set(["ゃ", "ゅ", "ょ", "ぁ", "ぃ", "ぅ", "ぇ", "ぉ", "ゎ"]);

const COMMON_READING_VARIANTS: Record<string, readonly string[]> = {
  日本: ["にほん", "にっぽん"],
  日本人: ["にほんじん", "にっぽんじん"],
  日本語: ["にほんご", "にっぽんご"],
  明日: ["あした", "あす", "みょうにち"],
  今日: ["きょう", "こんにち"],
  昨日: ["きのう", "さくじつ"],
  私: ["わたし", "わたくし", "あたし"],
  何: ["なに", "なん"],
  一人: ["ひとり", "いちにん"],
  二人: ["ふたり", "ににん"],
  一日: ["いちにち", "ついたち"],
  行く: ["いく", "ゆく"],
  良い: ["いい", "よい"],
  方: ["かた", "ほう"],
  中: ["なか", "ちゅう", "じゅう"],
  所: ["ところ", "しょ"],
};

const MAX_EXPECTED_CANDIDATES = 64;
const MAX_TRANSCRIPT_CANDIDATES = 16;
const DICT_READINGS_CACHE_MAX = 500;
const dictReadingsCache = new Map<string, string[]>();

export function katakanaToHiragana(text: string): string {
  return Array.from(text)
    .map((char) => {
      const code = char.charCodeAt(0);
      return code >= 0x30a1 && code <= 0x30f6
        ? String.fromCharCode(code - 0x60)
        : char;
    })
    .join("");
}

export function normalizeShadowText(text: string): string {
  return katakanaToHiragana(text)
    .replace(JAPANESE_PUNCTUATION_REGEX, "")
    .toLowerCase()
    .trim();
}

export function splitIntoMorae(text: string): string[] {
  const chars = Array.from(text);
  const morae: string[] = [];

  for (const char of chars) {
    if (COMBINING_SMALL_KANA.has(char) && morae.length > 0) {
      morae[morae.length - 1] += char;
    } else {
      morae.push(char);
    }
  }

  return morae;
}

function levenshteinMoraDistance(a: string[], b: string[]): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  const current = new Array<number>(b.length + 1).fill(0);

  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        current[j - 1] + 1,
        previous[j] + 1,
        previous[j - 1] + cost
      );
    }

    for (let j = 0; j <= b.length; j += 1) {
      previous[j] = current[j];
    }
  }

  return previous[b.length];
}

function scoreNormalizedPair(
  normalizedExpected: string,
  normalizedTranscript: string
): ShadowComparison {
  if (!normalizedTranscript) {
    return {
      normalizedExpected,
      normalizedTranscript,
      similarity: 0,
      result: "off",
    };
  }

  if (normalizedExpected === normalizedTranscript) {
    return {
      normalizedExpected,
      normalizedTranscript,
      similarity: 1,
      result: "close",
    };
  }

  const expectedMorae = splitIntoMorae(normalizedExpected);
  const transcriptMorae = splitIntoMorae(normalizedTranscript);
  const longestLength = Math.max(expectedMorae.length, transcriptMorae.length, 1);
  const distance = levenshteinMoraDistance(expectedMorae, transcriptMorae);
  const similarity = Math.max(0, 1 - distance / longestLength);

  const result =
    similarity >= 0.84 ? "close"
    : similarity >= 0.5 ? "partial"
    : "off";

  return {
    normalizedExpected,
    normalizedTranscript,
    similarity,
    result,
  };
}

export function compareShadowAttempt(expectedText: string, transcript: string): ShadowComparison {
  const normalizedExpected = normalizeShadowText(expectedText);
  const normalizedTranscript = normalizeShadowText(transcript);
  return scoreNormalizedPair(normalizedExpected, normalizedTranscript);
}

async function getDictionaryReadingsForSurface(
  surface: string,
  lookupFn: (
    query: string,
    options?: { readingHint?: string; limit?: number }
  ) => Promise<DictionaryEntry[]>,
  useCache: boolean
): Promise<string[]> {
  if (!hasKanji(surface)) {
    return [];
  }

  if (useCache && dictReadingsCache.has(surface)) {
    return dictReadingsCache.get(surface) ?? [];
  }

  try {
    const entries = await lookupFn(surface, { limit: 10 });
    const readings = new Set<string>();

    for (const entry of entries) {
      if (!entry.kanji.includes(surface)) {
        continue;
      }
      for (const reading of entry.readings) {
        const normalized = normalizeShadowText(reading);
        if (normalized) {
          readings.add(normalized);
        }
      }
    }

    const result = Array.from(readings);
    if (useCache) {
      if (dictReadingsCache.size >= DICT_READINGS_CACHE_MAX) {
        const oldestKey = dictReadingsCache.keys().next().value;
        if (oldestKey !== undefined) {
          dictReadingsCache.delete(oldestKey);
        }
      }
      dictReadingsCache.set(surface, result);
    }
    return result;
  } catch {
    return [];
  }
}

const FULLWIDTH_DIGITS_REGEX = /[０-９]/g;
const PURE_DIGITS_REGEX = /^[0-9]+$/;

const NATIVE_TSU_STEMS: Record<number, string> = {
  1: "ひと",
  2: "ふた",
  3: "みっ",
  4: "よっ",
  5: "いつ",
  6: "むっ",
  7: "なな",
  8: "やっ",
  9: "ここの",
};

function toAsciiDigits(text: string): string {
  return text.replace(FULLWIDTH_DIGITS_REGEX, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

function japaneseSmallNumberToKana(n: number): string {
  if (n <= 0 || n >= 10000) return "";
  const ones = ["", "いち", "に", "さん", "よん", "ご", "ろく", "なな", "はち", "きゅう"];
  const hundreds = [
    "",
    "ひゃく",
    "にひゃく",
    "さんびゃく",
    "よんひゃく",
    "ごひゃく",
    "ろっぴゃく",
    "ななひゃく",
    "はっぴゃく",
    "きゅうひゃく",
  ];
  const thousands = [
    "",
    "せん",
    "にせん",
    "さんぜん",
    "よんせん",
    "ごせん",
    "ろくせん",
    "ななせん",
    "はっせん",
    "きゅうせん",
  ];

  const th = Math.floor(n / 1000);
  const hu = Math.floor((n % 1000) / 100);
  const te = Math.floor((n % 100) / 10);
  const on = n % 10;

  let out = "";
  if (th > 0) out += thousands[th];
  if (hu > 0) out += hundreds[hu];
  if (te > 0) out += (te === 1 ? "" : ones[te]) + "じゅう";
  if (on > 0) out += ones[on];
  return out;
}

export function arabicIntegerToJapaneseReadings(
  rawDigits: string,
  nextSurface?: string
): string[] {
  const ascii = toAsciiDigits(rawDigits.trim());
  if (!PURE_DIGITS_REGEX.test(ascii) || ascii.length > 8) {
    return [];
  }
  const value = Number.parseInt(ascii, 10);
  if (!Number.isSafeInteger(value) || value < 0 || value > 99_999_999) {
    return [];
  }

  const readings = new Set<string>();

  if (value === 0) {
    readings.add("ぜろ");
    readings.add("れい");
    return Array.from(readings);
  }

  if (nextSurface === "つ" && value >= 1 && value <= 9) {
    readings.add(NATIVE_TSU_STEMS[value]);
  }
  if (nextSurface === "人") {
    if (value === 1) readings.add("ひと");
    if (value === 2) readings.add("ふた");
  }
  if (value === 4) {
    readings.add("よん");
    readings.add("し");
    readings.add("よ");
  } else if (value === 7) {
    readings.add("なな");
    readings.add("しち");
  } else if (value === 9) {
    readings.add("きゅう");
    readings.add("く");
  } else if (value === 10 && nextSurface === "つ") {
    readings.add("とお");
  }

  const man = Math.floor(value / 10000);
  const rem = value % 10000;
  let standard = "";
  if (man > 0) {
    standard += (man === 1 ? "いち" : japaneseSmallNumberToKana(man)) + "まん";
  }
  if (rem > 0) {
    standard += japaneseSmallNumberToKana(rem);
  }
  if (standard) {
    readings.add(standard);
  }

  return Array.from(readings);
}

async function getValidTokenReadings(
  token: JapaneseToken,
  lookupFn: ((
    query: string,
    options?: { readingHint?: string; limit?: number }
  ) => Promise<DictionaryEntry[]>) | null,
  useCache: boolean,
  nextToken?: JapaneseToken
): Promise<string[]> {
  const readings = new Set<string>();

  const primary = normalizeShadowText(token.reading ?? token.surface);
  if (primary) {
    readings.add(primary);
  }

  const asciiSurface = toAsciiDigits(token.surface);
  if (PURE_DIGITS_REGEX.test(asciiSurface)) {
    for (const numReading of arabicIntegerToJapaneseReadings(asciiSurface, nextToken?.surface)) {
      readings.add(numReading);
    }
  } else {
    const tsuMatch = asciiSurface.match(/^([0-9]+)つ$/);
    if (tsuMatch) {
      const n = Number.parseInt(tsuMatch[1], 10);
      if (NATIVE_TSU_STEMS[n]) {
        readings.add(`${NATIVE_TSU_STEMS[n]}つ`);
      }
    }
  }

  const builtIn = COMMON_READING_VARIANTS[token.surface];
  if (builtIn) {
    for (const variant of builtIn) {
      const normalized = normalizeShadowText(variant);
      if (normalized) {
        readings.add(normalized);
      }
    }
  }

  if (token.pos === "助詞") {
    if (token.surface === "は") readings.add("わ");
    if (token.surface === "へ") readings.add("え");
    if (token.surface === "を") readings.add("お");
  }

  if (lookupFn && hasKanji(token.surface)) {
    const dictReadings = await getDictionaryReadingsForSurface(token.surface, lookupFn, useCache);
    for (const reading of dictReadings) {
      readings.add(reading);
    }
  }

  return readings.size > 0 ? Array.from(readings) : [""];
}

function expandReadingCandidates(tokenReadings: string[][], maxCandidates: number): string[] {
  let candidates = [""];

  for (const options of tokenReadings) {
    const uniqueOptions = options.length > 0 ? options : [""];
    const next: string[] = [];
    const seen = new Set<string>();

    for (const prefix of candidates) {
      for (const option of uniqueOptions) {
        const combined = prefix + option;
        if (!seen.has(combined)) {
          seen.add(combined);
          next.push(combined);
          if (next.length >= maxCandidates) {
            break;
          }
        }
      }
      if (next.length >= maxCandidates) {
        break;
      }
    }

    candidates = next;
  }

  return candidates;
}

export async function normalizeShadowToKana(
  text: string,
  deps?: ShadowKanaDeps
): Promise<string> {
  const fallback = normalizeShadowText(text);
  if (!fallback) {
    return "";
  }

  const checkTauri = deps?.isTauri ?? isTauriRuntime;
  const analyzeFn = deps?.analyzeText ?? (checkTauri() ? analyzeJapaneseText : null);
  if (!analyzeFn) {
    return fallback;
  }

  try {
    const analysis = await analyzeFn(text);
    const normalized = normalizeShadowText(analysis.hiragana || text);
    return normalized || fallback;
  } catch {
    return fallback;
  }
}

export async function compareShadowAttemptByKana(
  expectedText: string,
  transcript: string,
  deps?: ShadowKanaDeps
): Promise<ShadowComparison> {
  const rawExpected = normalizeShadowText(expectedText);
  const rawTranscript = normalizeShadowText(transcript);

  if (!rawTranscript) {
    return {
      normalizedExpected: rawExpected,
      normalizedTranscript: "",
      similarity: 0,
      result: "off",
    };
  }

  // Exact normalized surface match is always a pass.
  if (rawExpected === rawTranscript) {
    return {
      normalizedExpected: rawExpected,
      normalizedTranscript: rawTranscript,
      similarity: 1,
      result: "close",
    };
  }

  const checkTauri = deps?.isTauri ?? isTauriRuntime;
  const canUseTauri = checkTauri();
  const analyzeFn = deps?.analyzeText ?? (canUseTauri ? analyzeJapaneseText : null);
  const lookupFn = deps?.lookupDictionary ?? (canUseTauri ? lookupJapaneseDictionary : null);
  const useCache = !deps?.lookupDictionary;

  if (!analyzeFn) {
    return scoreNormalizedPair(rawExpected, rawTranscript);
  }

  try {
    const [expectedAnalysis, transcriptAnalysis] = await Promise.all([
      analyzeFn(expectedText),
      analyzeFn(transcript),
    ]);

    const expectedTokenReadings =
      expectedAnalysis.tokens.length > 0
        ? await Promise.all(
            expectedAnalysis.tokens.map((token, idx) =>
              getValidTokenReadings(token, lookupFn, useCache, expectedAnalysis.tokens[idx + 1])
            )
          )
        : [[normalizeShadowText(expectedAnalysis.hiragana || expectedText)]];

    const transcriptTokenReadings =
      transcriptAnalysis.tokens.length > 0
        ? await Promise.all(
            transcriptAnalysis.tokens.map((token, idx) =>
              getValidTokenReadings(token, lookupFn, useCache, transcriptAnalysis.tokens[idx + 1])
            )
          )
        : [[normalizeShadowText(transcriptAnalysis.hiragana || transcript)]];

    const expectedCandidates = expandReadingCandidates(
      expectedTokenReadings,
      MAX_EXPECTED_CANDIDATES
    );
    const transcriptCandidates = expandReadingCandidates(
      transcriptTokenReadings,
      MAX_TRANSCRIPT_CANDIDATES
    );

    const primaryExpected =
      expectedCandidates[0] || normalizeShadowText(expectedAnalysis.hiragana || expectedText);
    const primaryTranscript =
      transcriptCandidates[0] || normalizeShadowText(transcriptAnalysis.hiragana || transcript);

    let best = scoreNormalizedPair(primaryExpected, primaryTranscript);
    if (best.similarity === 1) {
      return best;
    }

    for (const expCandidate of expectedCandidates) {
      for (const transCandidate of transcriptCandidates) {
        const candidateScore = scoreNormalizedPair(expCandidate, transCandidate);
        if (candidateScore.similarity > best.similarity) {
          best = candidateScore;
          if (best.similarity === 1) {
            return best;
          }
        }
      }
    }

    return best;
  } catch {
    return scoreNormalizedPair(rawExpected, rawTranscript);
  }
}

export function getShadowPairs(script: ShadowScript): ShadowPair[] {
  if (script.turns.length < 2 || script.turns.length % 2 !== 0) {
    throw new Error("Shadow script must contain an even number of alternating turns.");
  }

  const pairs: ShadowPair[] = [];

  for (let index = 0; index < script.turns.length; index += 2) {
    const assistant = script.turns[index];
    const user = script.turns[index + 1];

    if (assistant?.speaker !== "assistant" || user?.speaker !== "user") {
      throw new Error("Shadow script turns must alternate assistant and user lines.");
    }

    if (!assistant.text.trim() || !user.text.trim()) {
      throw new Error("Shadow script turns cannot be empty.");
    }

    pairs.push({ assistant, user });
  }

  return pairs;
}

export function shadowScriptHasRequiredMetadata(script: ShadowScript): boolean {
  return script.turns.every((turn) => {
    if (turn.speaker === "user" && !hasReadableHiragana(turn.reading)) {
      return false;
    }

    if (turn.speaker === "assistant" && !hasSpeakerLabel(turn.speakerLabel)) {
      return false;
    }

    return true;
  });
}

export function summarizeShadowAttempts(attempts: ShadowAttempt[]): ShadowAttemptSummary {
  return attempts.reduce<ShadowAttemptSummary>(
    (summary, attempt) => {
      summary[attempt.result] += 1;
      return summary;
    },
    { close: 0, partial: 0, off: 0, skipped: 0 }
  );
}

export function buildShadowSessionMessages(script: ShadowScript): Message[] {
  return script.turns.map((turn, index) => ({
    id: `${script.id}-${index}`,
    role: turn.speaker,
    content: turn.text,
    timestamp: new Date().toISOString(),
  }));
}
