import { SCENARIO_PHRASES, type ScenarioPhrase } from "@/data/scenario-phrases";
import type { VoiceConversationState } from "@/lib/voice-turn";

export const DEFAULT_MAX_CONVERSATION_HINTS = 5;
export const VOICE_HINT_PANEL_LIMIT = 8;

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
  /** Maximum number of hints to return. Defaults to 5. */
  limit?: number;
}

export interface ConversationHintPanelState {
  isOpen: boolean;
  expandedHintId: string | null;
}

export const INITIAL_CONVERSATION_HINT_PANEL_STATE: ConversationHintPanelState = {
  isOpen: false,
  expandedHintId: null,
};

export type ConversationHintPanelAction =
  | {
      type: "toggle";
      conversationState: VoiceConversationState;
      hasContent: boolean;
    }
  | { type: "close" }
  | { type: "toggle-phrase"; phraseId: string }
  | { type: "turn-submitted" }
  | { type: "conversation-state-changed"; nextState: VoiceConversationState }
  | { type: "screen-reset" };

/**
 * Pure selector returning up to `limit` (default 5) reviewed conversation hints
 * for a scenario.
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
        ? Math.max(0, Math.floor(options.limit))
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

export function hasConversationHintContent(
  hints: readonly ConversationHint[],
  objectives: readonly string[]
): boolean {
  if (hints.length > 0) return true;
  return objectives.some((item) => item.trim().length > 0);
}

export function canOpenConversationHints(
  conversationState: VoiceConversationState
): boolean {
  return conversationState === "listening" || conversationState === "idle";
}

export function shouldShowConversationHintsPanel(params: {
  isOpen: boolean;
  conversationState: VoiceConversationState;
  hasContent: boolean;
}): boolean {
  return params.isOpen && params.hasContent && params.conversationState !== "reviewing";
}

export function reduceConversationHintPanelState(
  state: ConversationHintPanelState,
  action: ConversationHintPanelAction
): ConversationHintPanelState {
  switch (action.type) {
    case "toggle":
      if (state.isOpen) {
        return INITIAL_CONVERSATION_HINT_PANEL_STATE;
      }
      if (!action.hasContent || !canOpenConversationHints(action.conversationState)) {
        return state;
      }
      return { isOpen: true, expandedHintId: null };
    case "close":
    case "turn-submitted":
    case "screen-reset":
      if (!state.isOpen && state.expandedHintId === null) {
        return state;
      }
      return INITIAL_CONVERSATION_HINT_PANEL_STATE;
    case "conversation-state-changed":
      if (action.nextState === "reviewing") {
        if (!state.isOpen && state.expandedHintId === null) {
          return state;
        }
        return INITIAL_CONVERSATION_HINT_PANEL_STATE;
      }
      return state;
    case "toggle-phrase":
      if (!state.isOpen) return state;
      return {
        ...state,
        expandedHintId: state.expandedHintId === action.phraseId ? null : action.phraseId,
      };
  }
}
