export const MIN_QUIZ_OPTIONS = 3;
export const MAX_QUIZ_OPTIONS = 4;

export const QUIZ_BLANK_REGEX =
  /(?:_{2,}|＿{2,}|[（([［【]\s*[\u3000\s_＿・\-－…○◯□？?]*[）)\]］】]|[◯○□])/gu;

export function normalizeQuizComparisonText(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, "")
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .toLowerCase();
}

export function normalizeQuizOptionKey(option: string): string {
  return option.normalize("NFKC").trim().replace(/\s+/g, "").toLowerCase();
}

export function stripQuizBlanks(prompt: string): string {
  return prompt.replace(QUIZ_BLANK_REGEX, " ").trim();
}

export function hasQuizBlank(prompt: string): boolean {
  QUIZ_BLANK_REGEX.lastIndex = 0;
  return QUIZ_BLANK_REGEX.test(prompt);
}

/**
 * Detect a dangling blank tacked onto an already finished sentence with no
 * surrounding words in the blank's clause, e.g. "この本はとても面白いです。（___）".
 * Legitimate two-sentence prompts like "きのう、デパートへいきました。とても（___）。"
 * still have content ("とても") in the blank's clause and return false.
 */
export function hasDanglingBlankAfterFinishedSentence(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || !hasQuizBlank(trimmed)) {
    return false;
  }

  // Split into clauses ending at full-stop/exclamation marks
  const segments = trimmed.split(/[。．!！]+/);
  if (segments.length < 2) {
    return false;
  }

  // Check if any clause after the first finished sentence contains a blank
  // with zero non-punctuation words around it.
  for (let i = 1; i < segments.length; i += 1) {
    const clause = segments[i].trim();
    if (!clause || !hasQuizBlank(clause)) {
      continue;
    }
    const contentAroundBlank = stripQuizBlanks(clause).replace(
      /[\s\u3000、,。．.！!？?「」『』()（）[\]［］【】・\-－〜～…]/gu,
      ""
    );
    if (contentAroundBlank.length === 0) {
      return true;
    }
  }

  return false;
}

export function normalizeQuizPromptStem(prompt: string): string {
  return normalizeQuizComparisonText(stripQuizBlanks(prompt)).replace(
    /[、,。．.！!？?「」『』()（）[\]［］【】・\-－〜～…]/gu,
    ""
  );
}

function charBigrams(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const chars = Array.from(text);
  if (chars.length < 2) {
    if (chars.length === 1) {
      counts.set(chars[0], 1);
    }
    return counts;
  }
  for (let i = 0; i < chars.length - 1; i += 1) {
    const gram = `${chars[i]}${chars[i + 1]}`;
    counts.set(gram, (counts.get(gram) ?? 0) + 1);
  }
  return counts;
}

/**
 * Character-bigram Sørensen-Dice similarity in [0, 1] on normalized prompt stems.
 * Catches reordered near-duplicates like:
 *   "ともだちはきのう、デパートへ（___）。" vs "きのう、ともだちとデパートへ（___）。" (0.75)
 * while keeping distinct prompts like:
 *   "わたしはきのう、えいがを（___）。" vs "きのう、ともだちとえいがを（___）。" (0.45)
 */
export function computePromptStemSimilarity(promptA: string, promptB: string): number {
  const stemA = normalizeQuizPromptStem(promptA);
  const stemB = normalizeQuizPromptStem(promptB);
  if (!stemA || !stemB) return 0;
  if (stemA === stemB) return 1;

  const gramsA = charBigrams(stemA);
  const gramsB = charBigrams(stemB);
  let totalA = 0;
  let totalB = 0;
  let overlap = 0;

  for (const count of gramsA.values()) totalA += count;
  for (const count of gramsB.values()) totalB += count;
  for (const [gram, countA] of gramsA.entries()) {
    const countB = gramsB.get(gram);
    if (countB) {
      overlap += Math.min(countA, countB);
    }
  }

  return totalA + totalB === 0 ? 0 : (2 * overlap) / (totalA + totalB);
}

export const INTRA_QUIZ_SIMILARITY_THRESHOLD = 0.72;
export const CROSS_QUIZ_SIMILARITY_THRESHOLD = 0.85;

export function findIntraQuizDuplicateErrors(
  prompts: readonly string[],
  threshold: number = INTRA_QUIZ_SIMILARITY_THRESHOLD
): string[] {
  const errors: string[] = [];
  for (let i = 0; i < prompts.length; i += 1) {
    for (let j = i + 1; j < prompts.length; j += 1) {
      const sim = computePromptStemSimilarity(prompts[i], prompts[j]);
      if (sim >= 0.999) {
        errors.push(`Question #${j + 1} duplicates Question #${i + 1}`);
      } else if (sim >= threshold) {
        errors.push(
          `Question #${j + 1} is too similar to Question #${i + 1} (similarity ${(sim * 100).toFixed(0)}%)`
        );
      }
    }
  }
  return errors;
}

export function findCrossQuizDuplicateErrors(
  prompts: readonly string[],
  recentPrompts: readonly string[],
  threshold: number = CROSS_QUIZ_SIMILARITY_THRESHOLD
): string[] {
  if (recentPrompts.length === 0) return [];
  const errors: string[] = [];
  prompts.forEach((prompt, idx) => {
    const matchedRecent = recentPrompts.find(
      (recent) => computePromptStemSimilarity(prompt, recent) >= threshold
    );
    if (matchedRecent) {
      errors.push(
        `Question #${idx + 1} repeats a question from a recent quiz ("${matchedRecent}")`
      );
    }
  });
  return errors;
}
