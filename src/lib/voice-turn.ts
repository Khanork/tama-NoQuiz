import { isAbortError } from "@/services/sse-parser";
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

const JAPANESE_KANA_OR_KANJI_RE =
  /[\u3040-\u309F\u30A0-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uFF66-\uFF9F々]/;

export function hasJapaneseKanaOrKanji(text: string): boolean {
  return JAPANESE_KANA_OR_KANJI_RE.test(text);
}

/**
 * Returns true when a non-empty Japanese voice transcript contains zero
 * kana/kanji characters (e.g. pure Latin/Romaji output). Empty/whitespace
 * transcripts return false so empty-turn handling stays unchanged.
 */
export function isMissingJapaneseScript(transcript?: string): boolean {
  const trimmed = transcript?.trim() ?? "";
  if (!trimmed) return false;
  return !hasJapaneseKanaOrKanji(trimmed);
}

/**
 * Returns true only when ASR confidence indicates a genuinely unclear utterance
 * worth interrupting the conversation for — rather than a single borderline token.
 */
export function isSevereLowConfidence(confidence?: AsrConfidence): boolean {
  if (!confidence?.lowConfidence) {
    return false;
  }
  return (
    confidence.avgLogprob < -0.65 ||
    confidence.minTokenProb < 0.22 ||
    confidence.lowConfidenceSpans.length >= 2
  );
}

export function shouldReviewTranscript(
  mode: VoiceTranscriptReviewMode,
  confidence?: AsrConfidence,
  accentPracticeEnabled = false,
  transcript?: string
): boolean {
  // Accent practice enriches the review bar when opened, without forcing review on acceptable turns.
  void accentPracticeEnabled;
  if (transcript !== undefined && !transcript.trim()) {
    return false;
  }
  if (mode === "always") return true;
  if (mode === "low-confidence") {
    return isSevereLowConfidence(confidence) || isMissingJapaneseScript(transcript);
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

export function isVoiceStreamDisconnectedError(message: string): boolean {
  return /disconnected/i.test(message);
}

export interface VoiceErrorTransition {
  isDisconnected: boolean;
  shouldResetSpeechActive: boolean;
  shouldClearPendingTurn: boolean;
  nextState: VoiceConversationState;
}

/**
 * Compute the safe voice state transition when `useVADRecorder` reports an error.
 * When the underlying audio stream disconnects (e.g. mic unplugged or Bluetooth
 * HFP drop), speech-active flags are reset and the controller moves to `"idle"`
 * rather than `"listening"` because the capture stream is no longer alive.
 */
export function resolveVoiceErrorTransition(params: {
  message: string;
  active: boolean;
  isListening: boolean;
  voiceTurnInFlight: boolean;
  voiceSpeechActive: boolean;
  hasPendingReview: boolean;
  currentState: VoiceConversationState;
}): VoiceErrorTransition {
  const {
    message,
    active,
    isListening,
    voiceTurnInFlight,
    voiceSpeechActive,
    hasPendingReview,
    currentState,
  } = params;

  const isDisconnected = isVoiceStreamDisconnectedError(message);
  if (isDisconnected) {
    const canReturnToIdle = !voiceTurnInFlight && !hasPendingReview;
    return {
      isDisconnected: true,
      shouldResetSpeechActive: true,
      shouldClearPendingTurn: canReturnToIdle,
      nextState: canReturnToIdle ? "idle" : currentState,
    };
  }

  if (
    active &&
    isListening &&
    !voiceTurnInFlight &&
    !voiceSpeechActive &&
    !hasPendingReview
  ) {
    return {
      isDisconnected: false,
      shouldResetSpeechActive: false,
      shouldClearPendingTurn: false,
      nextState: "listening",
    };
  }

  return {
    isDisconnected: false,
    shouldResetSpeechActive: false,
    shouldClearPendingTurn: false,
    nextState: currentState,
  };
}

/**
 * Single-shot mic reconnect helper: invokes `startVoice` once without any
 * automatic retry loop. On failure, restores the device-error warning banner,
 * transitions state to `"idle"`, and surfaces the error message.
 */
export async function runMicReconnectAttempt(params: {
  startVoice: () => Promise<unknown>;
  onSuccess: () => void;
  onFailure: (message: string) => void;
}): Promise<boolean> {
  try {
    await params.startVoice();
    params.onSuccess();
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    params.onFailure(message);
    return false;
  }
}

/**
 * Distinguish user-initiated cancellation (silent -> null) from real TTS
 * failures such as fetch timeouts or engine HTTP errors (surface to user).
 */
export function formatVoiceTtsError(
  err: unknown,
  abortedByUser: boolean
): string | null {
  if (abortedByUser || isAbortError(err)) {
    return null;
  }
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim();
  }
  return "Text-to-speech playback failed.";
}
