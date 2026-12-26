import { describe, expect, it } from "vitest";
import { FREE_PRACTICE_SCENARIO, SCENARIOS } from "@/data/scenarios";
import { SCENARIO_PHRASES } from "@/data/scenario-phrases";
import { hasJapaneseKanaOrKanji } from "@/lib/voice-turn";

const BUILT_IN_SCENARIOS = [FREE_PRACTICE_SCENARIO, ...SCENARIOS];

function countChar(text: string, target: string): number {
  let count = 0;
  for (const ch of text) {
    if (ch === target) count += 1;
  }
  return count;
}

describe("SCENARIO_PHRASES", () => {
  it("covers every built-in scenario with 8 to 10 phrases", () => {
    const builtInIds = BUILT_IN_SCENARIOS.map((s) => s.id).sort();
    expect(Object.keys(SCENARIO_PHRASES).sort()).toEqual(builtInIds);

    for (const scenario of BUILT_IN_SCENARIOS) {
      const phrases = SCENARIO_PHRASES[scenario.id];
      expect(phrases.length, `${scenario.id} phrase count`).toBeGreaterThanOrEqual(8);
      expect(phrases.length, `${scenario.id} phrase count`).toBeLessThanOrEqual(10);
    }
  });

  it("uses Japanese-only text, EN/ES gloss, situation, unique ids, and reviewed: false", () => {
    const seenIds = new Set<string>();

    for (const [scenarioId, phrases] of Object.entries(SCENARIO_PHRASES)) {
      const seenJaInScenario = new Set<string>();

      for (const phrase of phrases) {
        expect(seenIds.has(phrase.id), `duplicate id ${phrase.id}`).toBe(false);
        seenIds.add(phrase.id);

        expect(phrase.ja.trim().length, `${phrase.id} ja non-empty`).toBeGreaterThan(0);
        expect(
          seenJaInScenario.has(phrase.ja),
          `duplicate ja in ${scenarioId}: ${phrase.ja}`
        ).toBe(false);
        seenJaInScenario.add(phrase.ja);

        expect(phrase.gloss.en.trim().length, `${phrase.id} EN gloss`).toBeGreaterThan(0);
        expect(phrase.gloss.es.trim().length, `${phrase.id} ES gloss`).toBeGreaterThan(0);
        expect(phrase.situation.trim().length, `${phrase.id} situation`).toBeGreaterThan(0);
        expect(phrase.reviewed, `${phrase.id} must start unreviewed`).toBe(false);
      }
    }
  });

  it("ensures every ja has kana/kanji and zero Latin letters", () => {
    for (const phrases of Object.values(SCENARIO_PHRASES)) {
      for (const phrase of phrases) {
        expect(
          hasJapaneseKanaOrKanji(phrase.ja),
          `${phrase.id} must contain kana or kanji`
        ).toBe(true);
        expect(phrase.ja, `${phrase.id} must not contain Latin letters`).not.toMatch(
          /[A-Za-z\u00C0-\u024F]/
        );
      }
    }
  });

  it("ensures every gloss.es has matching counts of ¿ and ?", () => {
    for (const phrases of Object.values(SCENARIO_PHRASES)) {
      for (const phrase of phrases) {
        expect(
          countChar(phrase.gloss.es, "¿"),
          `${phrase.id} mismatched ¿ and ? in "${phrase.gloss.es}"`
        ).toBe(countChar(phrase.gloss.es, "?"));
      }
    }
  });
});
