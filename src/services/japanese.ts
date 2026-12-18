import { invoke } from "@tauri-apps/api/core";

export interface RubySegment {
  text: string;
  reading: string | null;
}

export interface JapaneseToken {
  surface: string;
  base_form: string;
  reading: string | null;
  pos: string;
  pos_detail: string;
  is_japanese: boolean;
  byte_start: number;
  byte_end: number;
  ruby_segments: RubySegment[];
}

export interface JapaneseAnalysis {
  text: string;
  hiragana: string;
  tokens: JapaneseToken[];
}

export interface DictionaryExample {
  japanese: string;
  translation: string;
}

export interface DictionarySense {
  pos: string[];
  glosses: string[];
  misc: string[];
  examples: DictionaryExample[];
}

export interface PitchAccentInfo {
  reading: string;
  accents: number[];
}

export interface SentencePitchToken {
  surface: string;
  base_form: string;
  reading: string | null;
  pos: string;
  is_japanese: boolean;
  accents: number[];
}

export interface DictionaryEntry {
  id: string;
  kanji: string[];
  readings: string[];
  common: boolean;
  senses: DictionarySense[];
  source: string;
  pitch_accents?: PitchAccentInfo[];
}

export interface DictionaryMetadata {
  source_id: string;
  display_name: string;
  version: string;
  dict_date: string;
  entry_count: number;
  license: string;
  attribution: string;
}

const JAPANESE_SCRIPT_REGEX = /[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const KANJI_REGEX = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3005-\u3007]/;
const BARE_KANA_REGEX = /^[\u3040-\u309f\u30a0-\u30ffー]+$/;

const ANALYSIS_CACHE_MAX = 500;
const analysisCache = new Map<string, JapaneseAnalysis>();
const SENTENCE_PITCH_CACHE_MAX = 200;
const sentencePitchCache = new Map<string, SentencePitchToken[]>();

export function hasJapaneseScript(text: string): boolean {
  return JAPANESE_SCRIPT_REGEX.test(text);
}

export function hasKanji(text: string): boolean {
  return KANJI_REGEX.test(text);
}

export function isBareKanaQuery(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length > 0 && BARE_KANA_REGEX.test(trimmed);
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getCachedJapaneseAnalysis(text: string): JapaneseAnalysis | undefined {
  const cached = analysisCache.get(text);
  if (cached) {
    // Refresh LRU recency
    analysisCache.delete(text);
    analysisCache.set(text, cached);
  }
  return cached;
}

export function clearJapaneseAnalysisCache(): void {
  analysisCache.clear();
  sentencePitchCache.clear();
}

export async function analyzeJapaneseText(text: string): Promise<JapaneseAnalysis> {
  if (!text) {
    return { text: "", hiragana: "", tokens: [] };
  }

  const cached = getCachedJapaneseAnalysis(text);
  if (cached) {
    return cached;
  }

  const result = await invoke<JapaneseAnalysis>("analyze_japanese_text", { text });
  if (analysisCache.size >= ANALYSIS_CACHE_MAX) {
    const oldestKey = analysisCache.keys().next().value;
    if (oldestKey !== undefined) {
      analysisCache.delete(oldestKey);
    }
  }
  analysisCache.set(text, result);
  return result;
}

export async function japaneseToHiragana(text: string): Promise<string> {
  return invoke<string>("japanese_to_hiragana", { text });
}

export async function lookupJapaneseDictionary(
  query: string,
  options?: { readingHint?: string; limit?: number }
): Promise<DictionaryEntry[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  // For bare kana queries (e.g. とる, はし, かける), do not narrow by a reading hint so
  // users see the full list of matching homograph entries.
  const effectiveHint = isBareKanaQuery(trimmed) ? null : (options?.readingHint ?? null);
  return invoke<DictionaryEntry[]>("lookup_japanese_dictionary", {
    query: trimmed,
    readingHint: effectiveHint,
    limit: options?.limit ?? null,
  });
}

export async function getDictionaryMetadata(): Promise<DictionaryMetadata> {
  return invoke<DictionaryMetadata>("get_dictionary_metadata");
}

export async function lookupSentencePitchAccents(
  text: string
): Promise<SentencePitchToken[]> {
  const trimmed = text.trim();
  if (!trimmed || !isTauriRuntime()) {
    return [];
  }

  const cached = sentencePitchCache.get(trimmed);
  if (cached) {
    sentencePitchCache.delete(trimmed);
    sentencePitchCache.set(trimmed, cached);
    return cached;
  }

  const result = await invoke<SentencePitchToken[]>("lookup_sentence_pitch_accents", {
    text: trimmed,
  });
  if (sentencePitchCache.size >= SENTENCE_PITCH_CACHE_MAX) {
    const oldestKey = sentencePitchCache.keys().next().value;
    if (oldestKey !== undefined) {
      sentencePitchCache.delete(oldestKey);
    }
  }
  sentencePitchCache.set(trimmed, result);
  return result;
}
