export type VoiceConversationState =
  | "idle"
  | "listening"
  | "transcribing"
  | "thinking"
  | "speaking";

// Rust VAD emits a chunk after 800 ms of silence. This additional window treats
// that event as a possible pause instead of immediately ending the learner's turn.
export const VOICE_CONTINUATION_GRACE_MS = 1200;

// Brief delay after TTS playback finishes so speaker tail cannot re-enter the mic.
export const POST_TTS_ECHO_GUARD_MS = 600;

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
