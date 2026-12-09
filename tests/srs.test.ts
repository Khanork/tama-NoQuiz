import { describe, expect, it } from "vitest";
import {
  calculateSM2,
  formatReviewInterval,
  inferVocabRepetitions,
} from "@/services/srs";

describe("calculateSM2", () => {
  const fixedNow = new Date(2026, 0, 10, 12, 0, 0);

  it("handles the Again -> Hard -> Good -> Easy progression using consecutive repetitions", () => {
    // Initial new card
    let interval = 1;
    let ef = 2.5;
    let timesReviewed = 0;
    let repetitions = 0;

    // 1. Again: resets repetitions to 0, schedules 1 day, penalizes EF
    const afterAgain = calculateSM2("again", interval, ef, timesReviewed, repetitions, fixedNow);
    expect(afterAgain.repetitions).toBe(0);
    expect(afterAgain.interval).toBe(1);
    expect(afterAgain.ease_factor).toBe(2.3);
    expect(afterAgain.times_reviewed).toBe(1);
    expect(afterAgain.next_review).toBe("2026-01-11");

    ({ interval, ease_factor: ef, times_reviewed: timesReviewed, repetitions } = afterAgain);

    // 2. Hard: advances repetitions 0 -> 1, distinct from Good and Easy
    const afterHard = calculateSM2("hard", interval, ef, timesReviewed, repetitions, fixedNow);
    expect(afterHard.repetitions).toBe(1);
    expect(afterHard.interval).toBe(2);
    expect(afterHard.ease_factor).toBe(2.16);
    expect(afterHard.times_reviewed).toBe(2);

    ({ interval, ease_factor: ef, times_reviewed: timesReviewed, repetitions } = afterHard);

    // 3. Good: advances repetitions 1 -> 2, graduates to 6-day step
    const afterGood = calculateSM2("good", interval, ef, timesReviewed, repetitions, fixedNow);
    expect(afterGood.repetitions).toBe(2);
    expect(afterGood.interval).toBe(6);
    expect(afterGood.ease_factor).toBe(2.16);
    expect(afterGood.times_reviewed).toBe(3);

    ({ interval, ease_factor: ef, times_reviewed: timesReviewed, repetitions } = afterGood);

    // 4. Easy: advances repetitions 2 -> 3, applies easy bonus and raises EF
    const afterEasy = calculateSM2("easy", interval, ef, timesReviewed, repetitions, fixedNow);
    expect(afterEasy.repetitions).toBe(3);
    expect(afterEasy.interval).toBeGreaterThan(afterGood.interval);
    expect(afterEasy.ease_factor).toBe(2.26);
    expect(afterEasy.times_reviewed).toBe(4);

    // 5. Subsequent Again on a mature card resets repetitions & interval while incrementing times_reviewed
    const afterLapse = calculateSM2(
      "again",
      afterEasy.interval,
      afterEasy.ease_factor,
      afterEasy.times_reviewed,
      afterEasy.repetitions,
      fixedNow
    );
    expect(afterLapse.repetitions).toBe(0);
    expect(afterLapse.interval).toBe(1);
    expect(afterLapse.times_reviewed).toBe(5);
  });

  it("produces strictly distinct ordered intervals for Again < Hard < Good < Easy at every repetition stage", () => {
    const stages = [
      { interval: 1, ef: 2.5, timesReviewed: 0, reps: 0 },
      { interval: 3, ef: 2.5, timesReviewed: 1, reps: 1 },
      { interval: 6, ef: 2.5, timesReviewed: 2, reps: 2 },
      { interval: 15, ef: 2.3, timesReviewed: 5, reps: 3 },
    ];

    for (const s of stages) {
      const again = calculateSM2("again", s.interval, s.ef, s.timesReviewed, s.reps, fixedNow);
      const hard = calculateSM2("hard", s.interval, s.ef, s.timesReviewed, s.reps, fixedNow);
      const good = calculateSM2("good", s.interval, s.ef, s.timesReviewed, s.reps, fixedNow);
      const easy = calculateSM2("easy", s.interval, s.ef, s.timesReviewed, s.reps, fixedNow);

      expect(again.interval).toBeLessThan(hard.interval);
      expect(hard.interval).toBeLessThan(good.interval);
      expect(good.interval).toBeLessThan(easy.interval);
    }
  });

  it("does not jump to mature intervals based on times_reviewed after an Again reset", () => {
    // Card has been reviewed 10 times historically, but just lapsed (repetitions === 0)
    const afterResetGood = calculateSM2("good", 1, 2.0, 10, 0, fixedNow);
    expect(afterResetGood.repetitions).toBe(1);
    expect(afterResetGood.interval).toBe(3);
    expect(afterResetGood.times_reviewed).toBe(11);
  });

  it("enforces ease factor floor (1.3) and max interval cap (365 days)", () => {
    const lowEf = calculateSM2("again", 1, 1.35, 3, 1, fixedNow);
    expect(lowEf.ease_factor).toBe(1.3);

    const capped = calculateSM2("easy", 300, 2.5, 10, 8, fixedNow);
    expect(capped.interval).toBe(365);
  });

  it("infers repetitions gracefully for legacy items missing repetitions", () => {
    expect(inferVocabRepetitions({ interval: 1, times_reviewed: 0 })).toBe(0);
    expect(inferVocabRepetitions({ interval: 3, times_reviewed: 1 })).toBe(1);
    expect(inferVocabRepetitions({ interval: 12, times_reviewed: 4 })).toBe(2);
    expect(inferVocabRepetitions({ interval: 12, times_reviewed: 4, repetitions: 0 })).toBe(0);
  });

  it("formats review intervals compactly for button labels", () => {
    expect(formatReviewInterval(1)).toBe("1d");
    expect(formatReviewInterval(6)).toBe("6d");
    expect(formatReviewInterval(30)).toBe("1mo");
    expect(formatReviewInterval(45)).toBe("1.5mo");
    expect(formatReviewInterval(365)).toBe("1y");
  });
});
