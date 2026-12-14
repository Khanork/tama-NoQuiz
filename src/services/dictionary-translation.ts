import { resolveTaskTarget, sendStructuredMessage, type JsonSchemaRequest } from "@/services/claude";
import type { DictionaryEntry } from "@/services/japanese";
import { extractJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import {
  getCachedDictionaryGlosses,
  saveCachedDictionaryGlosses,
} from "@/services/storage";

export const MAX_DICTIONARY_TRANSLATION_SENSES = 3;
export const DICTIONARY_TRANSLATION_LANGUAGE_VI = "vi";
export const DICTIONARY_AI_DISCLAIMER_VI = "AI dịch, có thể sai";

export interface DictionaryGlossTranslationResult {
  glosses: string[];
  model: string;
  fromCache: boolean;
}

const DICTIONARY_GLOSS_TRANSLATION_SCHEMA: JsonSchemaRequest = {
  name: "tama_dictionary_vi_glosses",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["senses"],
    properties: {
      senses: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_DICTIONARY_TRANSLATION_SENSES,
      },
    },
  },
};

export function getDictionaryTranslationModelKey(): string {
  const target = resolveTaskTarget("chat");
  return `${target.provider}:${target.model}`;
}

/**
 * Builds a concise prompt containing at most 3 JMdict senses and NO extra note field.
 */
export function buildDictionaryGlossTranslationPayload(entry: DictionaryEntry): {
  headword: string;
  reading: string;
  senses: Array<{ pos: string[]; glosses: string[] }>;
} {
  const headword = entry.kanji[0] ?? entry.readings[0] ?? "";
  const reading = entry.readings[0] ?? "";
  const limitedSenses = entry.senses
    .slice(0, MAX_DICTIONARY_TRANSLATION_SENSES)
    .map((sense) => ({
      pos: sense.pos.slice(0, 3),
      glosses: sense.glosses.slice(0, 6),
    }));

  return {
    headword,
    reading,
    senses: limitedSenses,
  };
}

export function parseTranslatedGlossesJson(raw: string, maxSenses: number): string[] {
  const extracted = extractJsonObject(raw);
  const parsed = parseLooseJsonObject(extracted);
  if (!parsed || !Array.isArray(parsed.senses)) {
    throw new Error("Invalid dictionary translation JSON response.");
  }

  const glosses = parsed.senses
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, Math.min(maxSenses, MAX_DICTIONARY_TRANSLATION_SENSES));

  if (glosses.length === 0) {
    throw new Error("Dictionary translation returned no meanings.");
  }
  return glosses;
}

export async function getCachedVietnameseGlosses(
  entryId: string,
  modelKey = getDictionaryTranslationModelKey()
): Promise<DictionaryGlossTranslationResult | null> {
  const cached = await getCachedDictionaryGlosses(
    entryId,
    DICTIONARY_TRANSLATION_LANGUAGE_VI,
    modelKey
  );
  if (!cached || cached.length === 0) {
    return null;
  }
  return {
    glosses: cached.slice(0, MAX_DICTIONARY_TRANSLATION_SENSES),
    model: modelKey,
    fromCache: true,
  };
}

export async function translateDictionaryEntryToVietnamese(
  entry: DictionaryEntry,
  options?: { forceRefresh?: boolean }
): Promise<DictionaryGlossTranslationResult> {
  const modelKey = getDictionaryTranslationModelKey();
  const payload = buildDictionaryGlossTranslationPayload(entry);

  if (payload.senses.length === 0) {
    throw new Error("Dictionary entry has no senses to translate.");
  }

  if (!options?.forceRefresh) {
    const cached = await getCachedVietnameseGlosses(entry.id, modelKey);
    if (cached) {
      return cached;
    }
  }

  const systemPrompt = [
    "You are a concise Japanese-to-Vietnamese dictionary gloss translator.",
    "Given a Japanese dictionary entry with 1 to 3 English JMdict senses, translate EACH sense accurately and concisely into natural Vietnamese.",
    `Return ONLY valid JSON: {"senses": ["...", ...]} with exactly ${payload.senses.length} item(s), matching the order of input senses.`,
    "Do NOT add notes, examples, romaji, or extra fields.",
  ].join("\n");

  const userPrompt = JSON.stringify(payload);
  const raw = await sendStructuredMessage(
    [
      {
        id: `dict-vi-${entry.id}`,
        role: "user",
        content: userPrompt,
        timestamp: new Date().toISOString(),
      },
    ],
    systemPrompt,
    {
      task: "chat",
      temperature: 0,
      maxTokens: 320,
      responseSchema: DICTIONARY_GLOSS_TRANSLATION_SCHEMA,
      subject: "dictionary gloss translation",
    }
  );

  const glosses = parseTranslatedGlossesJson(raw, payload.senses.length);
  await saveCachedDictionaryGlosses(
    entry.id,
    DICTIONARY_TRANSLATION_LANGUAGE_VI,
    modelKey,
    glosses
  );

  return {
    glosses,
    model: modelKey,
    fromCache: false,
  };
}
