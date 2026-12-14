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

export interface DictionaryEntry {
  id: string;
  kanji: string[];
  readings: string[];
  common: boolean;
  senses: DictionarySense[];
  source: string;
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

export async function analyzeJapaneseText(text: string): Promise<JapaneseAnalysis> {
  return invoke<JapaneseAnalysis>("analyze_japanese_text", { text });
}

export async function japaneseToHiragana(text: string): Promise<string> {
  return invoke<string>("japanese_to_hiragana", { text });
}

export async function lookupJapaneseDictionary(
  query: string,
  options?: { readingHint?: string; limit?: number }
): Promise<DictionaryEntry[]> {
  return invoke<DictionaryEntry[]>("lookup_japanese_dictionary", {
    query,
    readingHint: options?.readingHint ?? null,
    limit: options?.limit ?? null,
  });
}

export async function getDictionaryMetadata(): Promise<DictionaryMetadata> {
  return invoke<DictionaryMetadata>("get_dictionary_metadata");
}
