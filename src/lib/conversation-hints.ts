import { SCENARIO_PHRASES, type ScenarioPhrase } from "@/data/scenario-phrases";

export const DEFAULT_MAX_CONVERSATION_HINTS = 5;

export interface ConversationHint {
  id: string;
  ja: string;
  gloss: {
    en: string;
    es: string;
  };
  situation: string;
}

export interface GetConversationHintsOptions {
  /** Optional custom phrase bank (useful for tests or future banks). */
  phraseBank?: Readonly<Record<string, readonly ScenarioPhrase[]>>;
  /** Maximum number of hints to return (clamped to 0..5). Defaults to 5. */
  limit?: number;
}

/**
 * Pure selector returning up to 5 reviewed conversation hints for a scenario.
 * - Filters strictly by `scenarioId` (own property lookup only).
 * - Includes only entries with `reviewed === true`.
 * - Deduplicates by `id` and trimmed `ja`.
 * - Returns `[]` without throwing when no data is available.
 */
export function getConversationHintsForScenario(
  scenarioId: string | null | undefined,
  options?: GetConversationHintsOptions
): ConversationHint[] {
  const key = typeof scenarioId === "string" ? scenarioId.trim() : "";
  if (!key) return [];

  const maxCount =
    options?.limit === undefined
      ? DEFAULT_MAX_CONVERSATION_HINTS
      : Number.isFinite(options.limit)
        ? Math.min(DEFAULT_MAX_CONVERSATION_HINTS, Math.max(0, Math.floor(options.limit)))
        : 0;
  if (maxCount === 0) return [];

  const bank = options?.phraseBank ?? SCENARIO_PHRASES;
  if (!Object.prototype.hasOwnProperty.call(bank, key)) {
    return [];
  }

  const entries = bank[key];
  if (!Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  const seenIds = new Set<string>();
  const seenJa = new Set<string>();
  const hints: ConversationHint[] = [];

  for (const phrase of entries) {
    if (!phrase || phrase.reviewed !== true) continue;

    const id = phrase.id.trim();
    const ja = phrase.ja.trim();
    if (!id || !ja) continue;
    if (seenIds.has(id) || seenJa.has(ja)) continue;

    seenIds.add(id);
    seenJa.add(ja);
    hints.push({
      id,
      ja,
      gloss: {
        en: phrase.gloss.en,
        es: phrase.gloss.es,
      },
      situation: phrase.situation,
    });

    if (hints.length >= maxCount) break;
  }

  return hints;
}
