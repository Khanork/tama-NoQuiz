export interface WhisperPromptInput {
  userName?: string;
  scenarioTitleJa?: string;
  personaName?: string;
  dueVocab?: Array<{ word: string; reading?: string }>;
  focusPhrases?: string[];
  extraHints?: string[];
}

const MAX_PROMPT_LENGTH = 200;
const JAPANESE_KANA_OR_KANJI_RE =
  /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uFF66-\uFF9F々]/;

function cleanPart(raw?: string): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim();
}

function containsKanaOrKanji(text: string): boolean {
  return JAPANESE_KANA_OR_KANJI_RE.test(text);
}

/**
 * Build a concise Japanese `initial_prompt` for Whisper using ONLY real
 * scenario context, learner/persona names, and due SRS vocabulary / focus phrases.
 *
 * Generic filler phrases (such as "日本語の会話") are intentionally omitted
 * because small local Whisper models frequently hallucinate boilerplate prompts
 * verbatim on silence or quiet speech. Returns `undefined` when no real hints exist.
 */
export function buildWhisperInitialPrompt(input: WhisperPromptInput): string | undefined {
  const sections: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (text: string) => {
    const cleaned = cleanPart(text);
    if (!cleaned || !containsKanaOrKanji(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
    sections.push(cleaned);
  };

  const title = cleanPart(input.scenarioTitleJa);
  if (title) {
    pushUnique(title);
  }

  const persona = cleanPart(input.personaName);
  if (persona) {
    pushUnique(persona);
  }

  const userName = cleanPart(input.userName);
  if (userName) {
    pushUnique(userName);
  }

  const terms: string[] = [];
  const seenTerms = new Set<string>();
  const addTerm = (term?: string) => {
    const cleaned = cleanPart(term);
    if (
      !cleaned ||
      !containsKanaOrKanji(cleaned) ||
      seen.has(cleaned) ||
      seenTerms.has(cleaned)
    ) {
      return;
    }
    seenTerms.add(cleaned);
    terms.push(cleaned);
  };

  for (const item of input.dueVocab ?? []) {
    addTerm(item.word);
  }
  for (const phrase of input.focusPhrases ?? []) {
    addTerm(phrase);
  }
  for (const hint of input.extraHints ?? []) {
    addTerm(hint);
  }

  if (terms.length > 0) {
    pushUnique(terms.join("、"));
  }

  if (sections.length === 0) {
    return undefined;
  }

  let combined = `${sections.join("。")}。`;
  if (combined.length > MAX_PROMPT_LENGTH) {
    combined = combined.slice(0, MAX_PROMPT_LENGTH - 1).replace(/[、。\s]+$/u, "") + "。";
  }

  return combined || undefined;
}
