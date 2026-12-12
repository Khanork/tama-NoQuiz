export interface WhisperPromptInput {
  userName?: string;
  scenarioTitleJa?: string;
  personaName?: string;
  dueVocab?: Array<{ word: string; reading?: string }>;
  focusPhrases?: string[];
  extraHints?: string[];
}

const MAX_PROMPT_LENGTH = 200;

function cleanPart(raw?: string): string {
  if (!raw) return "";
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Build a concise Japanese `initial_prompt` for Whisper using scenario context,
 * learner name, and due SRS vocabulary / focus phrases.
 *
 * Including natural Japanese punctuation (`、` / `。`) also guides Whisper to
 * emit punctuated Japanese instead of unpunctuated kana/romaji streams.
 */
export function buildWhisperInitialPrompt(input: WhisperPromptInput): string | undefined {
  const sections: string[] = [];
  const seen = new Set<string>();

  const pushUnique = (text: string) => {
    const cleaned = cleanPart(text);
    if (!cleaned || seen.has(cleaned)) return;
    seen.add(cleaned);
    sections.push(cleaned);
  };

  pushUnique("日本語の会話");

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
    pushUnique(`名前は${userName}`);
  }

  const terms: string[] = [];
  const seenTerms = new Set<string>();
  const addTerm = (term?: string) => {
    const cleaned = cleanPart(term);
    if (!cleaned || seenTerms.has(cleaned)) return;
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

  // If we only have the default header with no context, still return a concise
  // Japanese punctuation hint so Whisper favors punctuated Japanese output.
  let combined = `${sections.join("。")}。`;
  if (combined.length > MAX_PROMPT_LENGTH) {
    combined = combined.slice(0, MAX_PROMPT_LENGTH - 1).replace(/[、。\s]+$/u, "") + "。";
  }

  return combined || undefined;
}
