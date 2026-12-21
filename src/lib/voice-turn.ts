import type { AsrConfidence, VoiceTranscriptReviewMode } from "@/types";

export type VoiceConversationState =
  | "idle"
  | "listening"
  | "transcribing"
  | "reviewing"
  | "thinking"
  | "speaking";

// Rust VAD emits a chunk after 800 ms of silence. This additional window treats
// that event as a possible pause instead of immediately ending the learner's turn.
export const VOICE_CONTINUATION_GRACE_MS = 1200;

// Brief delay after TTS playback finishes so speaker tail cannot re-enter the mic.
export const POST_TTS_ECHO_GUARD_MS = 600;

// Consecutive clipping turns (>= 0.2% clipped samples) before showing an audio warning banner.
export const CONSECUTIVE_CLIPPING_TURNS_THRESHOLD = 2;

export interface VoiceTurnReadiness {
  isInactive: boolean;
  turnInFlight: boolean;
  speechActive: boolean;
  continuationElapsed: boolean;
  pendingTranscriptions: number;
}

export function canFinalizeVoiceTurn(state: VoiceTurnReadiness): boolean {
  return (
    !state.isInactive &&
    !state.turnInFlight &&
    !state.speechActive &&
    state.continuationElapsed &&
    state.pendingTranscriptions <= 0
  );
}

export function canInterruptVoiceTurn(state: VoiceConversationState): boolean {
  return state === "speaking" || state === "thinking";
}

export function isPushToTalkDisabled(params: {
  conversationState: VoiceConversationState;
  isListening: boolean;
  isPushToTalkFinalizing: boolean;
}): boolean {
  const { conversationState, isListening, isPushToTalkFinalizing } = params;
  const canStartOrInterrupt =
    conversationState === "listening" || canInterruptVoiceTurn(conversationState);
  return !canStartOrInterrupt || !isListening || isPushToTalkFinalizing;
}

export function combineTranscriptParts(parts: string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .join("")
    .trim();
}

export function shouldReviewTranscript(
  mode: VoiceTranscriptReviewMode,
  confidence?: AsrConfidence,
  accentPracticeEnabled = false
): boolean {
  if (accentPracticeEnabled) return true;
  if (mode === "always") return true;
  if (mode === "low-confidence") {
    return Boolean(confidence?.lowConfidence);
  }
  return false;
}

export function mergeAsrConfidences(
  confidences: Array<AsrConfidence | undefined>
): AsrConfidence | undefined {
  const valid = confidences.filter((c): c is AsrConfidence => Boolean(c));
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];

  const avgLogprob =
    valid.reduce((sum, item) => sum + item.avgLogprob, 0) / valid.length;
  const minTokenProb = Math.min(...valid.map((item) => item.minTokenProb));
  const noSpeechProb = Math.max(...valid.map((item) => item.noSpeechProb));
  const lowConfidenceSpans = valid.flatMap((item) => item.lowConfidenceSpans);
  const lowConfidence = valid.some((item) => item.lowConfidence);

  return {
    avgLogprob,
    minTokenProb,
    noSpeechProb,
    lowConfidence,
    lowConfidenceSpans,
  };
}

export function nextConsecutiveClippingCount(
  currentCount: number,
  isClipping: boolean
): number {
  return isClipping ? currentCount + 1 : 0;
}
