export type PitchAccentCategory = "heiban" | "atamadaka" | "nakadaka" | "odaka";

export interface PitchCategoryMeta {
  kanji: string;
  colorClass: string;
  badgeClass: string;
  strokeColor: string;
}

export const PITCH_CATEGORY_META: Record<PitchAccentCategory, PitchCategoryMeta> = {
  heiban: {
    kanji: "平板",
    colorClass: "text-sky-700 dark:text-sky-300",
    badgeClass:
      "border-sky-500/35 bg-sky-500/10 text-sky-700 dark:text-sky-300",
    strokeColor: "#0284c7",
  },
  atamadaka: {
    kanji: "頭高",
    colorClass: "text-rose-700 dark:text-rose-300",
    badgeClass:
      "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300",
    strokeColor: "#e11d48",
  },
  nakadaka: {
    kanji: "中高",
    colorClass: "text-amber-700 dark:text-amber-300",
    badgeClass:
      "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    strokeColor: "#d97706",
  },
  odaka: {
    kanji: "尾高",
    colorClass: "text-emerald-700 dark:text-emerald-300",
    badgeClass:
      "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    strokeColor: "#059669",
  },
};

const SMALL_COMBINING_KANA = new Set([
  "ゃ",
  "ゅ",
  "ょ",
  "ぁ",
  "ぃ",
  "ぅ",
  "ぇ",
  "ぉ",
  "ゎ",
  "ャ",
  "ュ",
  "ョ",
  "ァ",
  "ィ",
  "ゥ",
  "ェ",
  "ォ",
  "ヮ",
]);

/**
 * Splits a kana reading into Japanese morae, combining small yōon/digraph kana
 * (ゃ, ゅ, ょ, ぁ, ぃ, ぅ, ぇ, ぉ, ゎ and katakana equivalents) with the preceding
 * character, while keeping sokuon (っ/ッ) and prolonged sound marks (ー) as
 * independent morae.
 */
export function splitIntoPitchMorae(reading: string): string[] {
  const trimmed = reading.trim();
  if (!trimmed) return [];

  const morae: string[] = [];
  for (const ch of Array.from(trimmed)) {
    if (SMALL_COMBINING_KANA.has(ch) && morae.length > 0) {
      morae[morae.length - 1] += ch;
    } else {
      morae.push(ch);
    }
  }
  return morae;
}

export interface ComputedPitchPattern {
  morae: string[];
  downstep: number;
  category: PitchAccentCategory;
  /** High (true) or Low (false) level for each mora */
  levels: boolean[];
  /** Whether a following particle stays High (Heiban) or drops/stays Low */
  particleHigh: boolean;
  /** 0-based index of the mora where the pitch drops after it, or null for Heiban */
  dropAfterIndex: number | null;
}

/**
 * Computes standard Tokyo Japanese pitch accent levels from a kana reading and
 * a downstep mora number (0 = 平板 Heiban, 1 = 頭高 Atamadaka, 1 < n < len = 中高
 * Nakadaka, n == len > 1 = 尾高 Odaka).
 */
export function computePitchPattern(
  reading: string,
  downstep: number
): ComputedPitchPattern | null {
  const morae = splitIntoPitchMorae(reading);
  const count = morae.length;
  if (count === 0) return null;
  if (!Number.isInteger(downstep) || downstep < 0 || downstep > count) {
    return null;
  }

  let category: PitchAccentCategory;
  if (downstep === 0) {
    category = "heiban";
  } else if (downstep === 1) {
    category = "atamadaka";
  } else if (downstep === count) {
    category = "odaka";
  } else {
    category = "nakadaka";
  }

  const levels: boolean[] = [];
  for (let i = 0; i < count; i++) {
    if (downstep === 0) {
      // 平板: L H H H ... (particle stays H)
      levels.push(i > 0);
    } else if (downstep === 1) {
      // 頭高: H L L L ... (particle stays L)
      levels.push(i === 0);
    } else {
      // 中高 / 尾高: L H ... H(downstep-1) L ...
      levels.push(i > 0 && i < downstep);
    }
  }

  return {
    morae,
    downstep,
    category,
    levels,
    particleHigh: downstep === 0,
    dropAfterIndex: downstep > 0 ? downstep - 1 : null,
  };
}
