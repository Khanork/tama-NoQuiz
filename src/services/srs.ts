import type { VocabItem, SRSRating } from "@/types";
import { updateVocabItem } from "@/services/storage";
import { addLocalDays } from "@/services/local-date";

/**
 * SM-2 quality scores mapped from our 4-point rating scale.
 *   again → 0 (complete failure, resets consecutive repetitions)
 *   hard  → 3 (correct with serious difficulty)
 *   good  → 4 (correct with minor hesitation)
 *   easy  → 5 (effortless recall)
 */
const QUALITY: Record<SRSRating, number> = {
  again: 0,
  hard: 3,
  good: 4,
  easy: 5,
};

const MIN_EASE_FACTOR = 1.3;
const MAX_INTERVAL_DAYS = 365;
const HARD_INTERVAL_MULTIPLIER = 1.2;
const EASY_BONUS_MULTIPLIER = 1.3;

export interface SRSUpdate {
  interval: number;
  ease_factor: number;
  next_review: string;
  times_reviewed: number;
  repetitions: number;
}

/**
 * Resolve consecutive successful repetitions for a vocab item, providing a
 * backward-compatible fallback for older items that lacked the `repetitions` field.
 */
export function inferVocabRepetitions(
  item: Pick<VocabItem, "interval" | "times_reviewed"> & { repetitions?: number }
): number {
  if (typeof item.repetitions === "number" && Number.isFinite(item.repetitions)) {
    return Math.max(0, Math.floor(item.repetitions));
  }
  if (item.interval >= 6) return 2;
  if (item.times_reviewed > 0) return 1;
  return 0;
}

function clampInterval(days: number): number {
  return Math.max(1, Math.min(Math.round(days), MAX_INTERVAL_DAYS));
}

function nextEaseFactor(currentEaseFactor: number, quality: number): number {
  const updated =
    currentEaseFactor + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02));
  return Math.max(MIN_EASE_FACTOR, updated);
}

/**
 * Core SM-2 algorithm using consecutive successful `repetitions` (separate from
 * cumulative `times_reviewed`). Guarantees:
 * - `again` resets `repetitions` to 0 and schedules 1 day.
 * - `hard`, `good`, and `easy` produce strictly ordered distinct intervals
 *   (until reaching the 365-day cap).
 */
export function calculateSM2(
  rating: SRSRating,
  currentInterval: number,
  currentEaseFactor: number,
  timesReviewed: number,
  currentRepetitions: number = 0,
  now: Date = new Date()
): SRSUpdate {
  const safeInterval = Math.max(1, currentInterval);
  const safeReps = Math.max(0, Math.floor(currentRepetitions));
  const safeTimesReviewed = Math.max(0, Math.floor(timesReviewed));
  const q = QUALITY[rating];

  let interval: number;
  let ef: number;
  let repetitions: number;

  if (rating === "again") {
    interval = 1;
    ef = Math.max(MIN_EASE_FACTOR, currentEaseFactor - 0.2);
    repetitions = 0;
  } else {
    ef = nextEaseFactor(currentEaseFactor, q);
    repetitions = safeReps + 1;

    if (safeReps === 0) {
      // First successful recall (or first pass after an "again" lapse).
      if (rating === "hard") {
        interval = 2;
      } else if (rating === "good") {
        interval = 3;
      } else {
        interval = 5;
      }
    } else if (safeReps === 1) {
      // Second consecutive recall: graduate toward the classic 6-day step.
      const hardDays = Math.max(
        3,
        Math.round(safeInterval * HARD_INTERVAL_MULTIPLIER)
      );
      const goodDays = Math.max(hardDays + 1, 6);
      const easyDays = Math.max(
        goodDays + 2,
        Math.round(goodDays * EASY_BONUS_MULTIPLIER)
      );

      if (rating === "hard") {
        interval = hardDays;
      } else if (rating === "good") {
        interval = goodDays;
      } else {
        interval = easyDays;
      }
    } else {
      // Mature SM-2 progression with distinct Hard / Good / Easy curves.
      const goodEf = nextEaseFactor(currentEaseFactor, QUALITY.good);
      const easyEf = nextEaseFactor(currentEaseFactor, QUALITY.easy);

      const hardDays = Math.max(
        safeInterval + 1,
        Math.round(safeInterval * HARD_INTERVAL_MULTIPLIER)
      );
      const goodDays = Math.max(
        hardDays + 1,
        Math.round(safeInterval * goodEf)
      );
      const easyDays = Math.max(
        goodDays + 1,
        Math.round(safeInterval * easyEf * EASY_BONUS_MULTIPLIER)
      );

      if (rating === "hard") {
        interval = hardDays;
      } else if (rating === "good") {
        interval = goodDays;
      } else {
        interval = easyDays;
      }
    }
  }

  interval = clampInterval(interval);
  const nextReviewStr = addLocalDays(now, interval);

  return {
    interval,
    ease_factor: Math.round(ef * 100) / 100,
    next_review: nextReviewStr,
    times_reviewed: safeTimesReviewed + 1,
    repetitions,
  };
}

/**
 * Format an SM-2 day interval into a compact label for rating buttons (e.g. `1d`, `6d`, `1.5mo`, `1y`).
 */
export function formatReviewInterval(days: number): string {
  const safeDays = Math.max(1, Math.round(days));
  if (safeDays < 30) {
    return `${safeDays}d`;
  }
  if (safeDays < 365) {
    const months = safeDays / 30;
    const rounded = Math.round(months * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}mo` : `${rounded.toFixed(1)}mo`;
  }
  const years = Math.round((safeDays / 365) * 10) / 10;
  return Number.isInteger(years) ? `${years}y` : `${years.toFixed(1)}y`;
}

/**
 * Apply a review rating to a vocabulary item and persist the result.
 * Returns the updated item, or null if the item wasn't found.
 */
export async function reviewVocabItem(
  item: VocabItem,
  rating: SRSRating
): Promise<VocabItem | null> {
  const update = calculateSM2(
    rating,
    item.interval,
    item.ease_factor,
    item.times_reviewed,
    inferVocabRepetitions(item)
  );

  return await updateVocabItem(item.id, update);
}
