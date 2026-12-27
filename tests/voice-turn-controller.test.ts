import { describe, expect, it } from "vitest";
import {
  CONSECUTIVE_CLIPPING_TURNS_THRESHOLD,
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  canInterruptVoiceTurn,
  combineTranscriptParts,
  formatVoiceTtsError,
  hasJapaneseKanaOrKanji,
  isMissingJapaneseScript,
  isPushToTalkDisabled,
  nextConsecutiveClippingCount,
  resolveVoiceErrorTransition,
  runMicReconnectAttempt,
  shouldReviewTranscript,
} from "@/lib/voice-turn";

describe("useVoiceTurnController helpers", () => {
  it("keeps standard continuation grace and echo guard windows", () => {
    expect(VOICE_CONTINUATION_GRACE_MS).toBe(1200);
    expect(POST_TTS_ECHO_GUARD_MS).toBe(600);
  });

  it("combines non-empty Japanese transcript chunks without losing content", () => {
    expect(combineTranscriptParts(["  すみません、", "", "  コーヒーをください。 "])).toBe(
      "すみません、コーヒーをください。"
    );
    expect(combineTranscriptParts(["   ", ""])).toBe("");
  });

  it("only allows turn finalization when active, idle, silent, elapsed, and transcribed", () => {
    const ready = {
      isInactive: false,
      turnInFlight: false,
      speechActive: false,
      continuationElapsed: true,
      pendingTranscriptions: 0,
    };
    expect(canFinalizeVoiceTurn(ready)).toBe(true);
    expect(canFinalizeVoiceTurn({ ...ready, isInactive: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, turnInFlight: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, speechActive: true })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, continuationElapsed: false })).toBe(false);
    expect(canFinalizeVoiceTurn({ ...ready, pendingTranscriptions: 1 })).toBe(false);
  });

  it("allows interrupting AI and using Push-to-Talk during speaking and thinking states", () => {
    expect(canInterruptVoiceTurn("speaking")).toBe(true);
    expect(canInterruptVoiceTurn("thinking")).toBe(true);
    expect(canInterruptVoiceTurn("listening")).toBe(false);
    expect(canInterruptVoiceTurn("transcribing")).toBe(false);
    expect(canInterruptVoiceTurn("idle")).toBe(false);

    // Push-to-talk enabled in listening, speaking, and thinking when mic is active
    expect(
      isPushToTalkDisabled({
        conversationState: "listening",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(false);
    expect(
      isPushToTalkDisabled({
        conversationState: "speaking",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(false);
    expect(
      isPushToTalkDisabled({
        conversationState: "thinking",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(false);

    // Still disabled while idle, transcribing own speech, finalizing, or mic inactive
    expect(
      isPushToTalkDisabled({
        conversationState: "transcribing",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(true);
    expect(
      isPushToTalkDisabled({
        conversationState: "idle",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(true);
    expect(
      isPushToTalkDisabled({
        conversationState: "speaking",
        isListening: false,
        isPushToTalkFinalizing: false,
      })
    ).toBe(true);
    expect(
      isPushToTalkDisabled({
        conversationState: "speaking",
        isListening: true,
        isPushToTalkFinalizing: true,
      })
    ).toBe(true);
    expect(
      isPushToTalkDisabled({
        conversationState: "reviewing",
        isListening: true,
        isPushToTalkFinalizing: false,
      })
    ).toBe(true);
    expect(canInterruptVoiceTurn("reviewing")).toBe(false);
  });

  it("tracks consecutive clipping turns and resets on a clean turn", () => {
    expect(CONSECUTIVE_CLIPPING_TURNS_THRESHOLD).toBe(2);

    let streak = 0;
    streak = nextConsecutiveClippingCount(streak, true);
    expect(streak).toBe(1);
    expect(streak >= CONSECUTIVE_CLIPPING_TURNS_THRESHOLD).toBe(false);

    streak = nextConsecutiveClippingCount(streak, true);
    expect(streak).toBe(2);
    expect(streak >= CONSECUTIVE_CLIPPING_TURNS_THRESHOLD).toBe(true);

    // Clean turn resets the streak
    streak = nextConsecutiveClippingCount(streak, false);
    expect(streak).toBe(0);
  });

  it("does not interrupt acceptable turns even when accent practice is enabled, and only blocks severe low-confidence turns", () => {
    const confident = {
      avgLogprob: -0.1,
      minTokenProb: 0.9,
      noSpeechProb: 0.05,
      lowConfidence: false,
      lowConfidenceSpans: [],
    };
    const mildDip = {
      avgLogprob: -0.22,
      minTokenProb: 0.30,
      noSpeechProb: 0.05,
      lowConfidence: true,
      lowConfidenceSpans: [{ text: "を", prob: 0.30 }],
    };
    const severeUncertain = {
      avgLogprob: -0.82,
      minTokenProb: 0.24,
      noSpeechProb: 0.1,
      lowConfidence: true,
      lowConfidenceSpans: [{ text: "映画", prob: 0.24 }],
    };
    const multiSpanUncertain = {
      avgLogprob: -0.35,
      minTokenProb: 0.28,
      noSpeechProb: 0.05,
      lowConfidence: true,
      lowConfidenceSpans: [
        { text: "映画", prob: 0.28 },
        { text: "見", prob: 0.34 },
      ],
    };

    expect(shouldReviewTranscript("off", confident)).toBe(false);
    expect(shouldReviewTranscript("off", severeUncertain)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", confident)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", mildDip)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", severeUncertain)).toBe(true);
    expect(shouldReviewTranscript("low-confidence", multiSpanUncertain)).toBe(true);
    expect(shouldReviewTranscript("always", confident)).toBe(true);

    // Accent practice ON no longer forces blocking review on acceptable turns
    expect(shouldReviewTranscript("off", confident, true)).toBe(false);
    expect(shouldReviewTranscript("off", undefined, true)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", confident, true)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", mildDip, true)).toBe(false);
    expect(shouldReviewTranscript("low-confidence", severeUncertain, true)).toBe(true);
    expect(shouldReviewTranscript("always", confident, true)).toBe(true);
  });

  it("treats non-empty transcripts without kana/kanji (Romaji) like low-confidence while preserving off and empty behavior", () => {
    const confident = {
      avgLogprob: -0.08,
      minTokenProb: 0.92,
      noSpeechProb: 0.03,
      lowConfidence: false,
      lowConfidenceSpans: [],
    };

    const romaji = "Hochimen Shii,Jouhoushushin,Dakku no Gakusei desu.";
    const japanese = "ホーチミン市の情報通信大学の学生です。";
    const mixed = "Khangです。ITを勉強しています。";
    const empty = "   ";

    expect(hasJapaneseKanaOrKanji(romaji)).toBe(false);
    expect(hasJapaneseKanaOrKanji(japanese)).toBe(true);
    expect(hasJapaneseKanaOrKanji(mixed)).toBe(true);
    expect(isMissingJapaneseScript(romaji)).toBe(true);
    expect(isMissingJapaneseScript(japanese)).toBe(false);
    expect(isMissingJapaneseScript(mixed)).toBe(false);
    expect(isMissingJapaneseScript("")).toBe(false);
    expect(isMissingJapaneseScript(empty)).toBe(false);

    // Pure Romaji / Latin: opens review in low-confidence and always, skipped in off
    expect(shouldReviewTranscript("low-confidence", confident, false, romaji)).toBe(true);
    expect(shouldReviewTranscript("low-confidence", undefined, false, romaji)).toBe(true);
    expect(shouldReviewTranscript("always", confident, false, romaji)).toBe(true);
    expect(shouldReviewTranscript("off", confident, false, romaji)).toBe(false);
    expect(shouldReviewTranscript("off", undefined, false, romaji)).toBe(false);

    // Normal Japanese: follows normal confidence rules across all modes
    expect(shouldReviewTranscript("low-confidence", confident, false, japanese)).toBe(false);
    expect(
      shouldReviewTranscript(
        "low-confidence",
        { ...confident, avgLogprob: -0.8, lowConfidence: true },
        false,
        japanese
      )
    ).toBe(true);
    expect(shouldReviewTranscript("always", confident, false, japanese)).toBe(true);
    expect(shouldReviewTranscript("off", confident, false, japanese)).toBe(false);

    // Mixed Latin + kana/kanji: treated as valid Japanese script
    expect(shouldReviewTranscript("low-confidence", confident, false, mixed)).toBe(false);
    expect(shouldReviewTranscript("always", confident, false, mixed)).toBe(true);
    expect(shouldReviewTranscript("off", confident, false, mixed)).toBe(false);

    // Empty / whitespace transcript: never opens review in any mode
    expect(shouldReviewTranscript("low-confidence", confident, false, "")).toBe(false);
    expect(shouldReviewTranscript("low-confidence", confident, false, empty)).toBe(false);
    expect(shouldReviewTranscript("always", confident, false, empty)).toBe(false);
    expect(shouldReviewTranscript("always", confident, true, empty)).toBe(false);
    expect(shouldReviewTranscript("off", confident, false, empty)).toBe(false);
  });

  it("resets speech-active and moves to idle (never listening) when voice-error reports disconnect", () => {
    const disconnectMsg = "Audio input stream disconnected unexpectedly";

    // Disconnected mid-speech: must reset speech-active flag and transition to idle
    const midSpeech = resolveVoiceErrorTransition({
      message: disconnectMsg,
      active: true,
      isListening: true,
      voiceTurnInFlight: false,
      voiceSpeechActive: true,
      hasPendingReview: false,
      currentState: "listening",
    });
    expect(midSpeech).toEqual({
      isDisconnected: true,
      shouldResetSpeechActive: true,
      shouldClearPendingTurn: true,
      nextState: "idle",
    });

    // Disconnected while waiting/listening: must transition to idle, not listening
    const whileWaiting = resolveVoiceErrorTransition({
      message: disconnectMsg,
      active: true,
      isListening: false,
      voiceTurnInFlight: false,
      voiceSpeechActive: false,
      hasPendingReview: false,
      currentState: "listening",
    });
    expect(whileWaiting).toEqual({
      isDisconnected: true,
      shouldResetSpeechActive: true,
      shouldClearPendingTurn: true,
      nextState: "idle",
    });

    // Disconnected while reviewing transcript: reset speech-active, preserve reviewing state
    const whileReviewing = resolveVoiceErrorTransition({
      message: disconnectMsg,
      active: true,
      isListening: false,
      voiceTurnInFlight: false,
      voiceSpeechActive: true,
      hasPendingReview: true,
      currentState: "reviewing",
    });
    expect(whileReviewing).toEqual({
      isDisconnected: true,
      shouldResetSpeechActive: true,
      shouldClearPendingTurn: false,
      nextState: "reviewing",
    });

    // Non-disconnect error while mic is dead must NOT force listening
    const deadMicError = resolveVoiceErrorTransition({
      message: "Whisper transcription failed",
      active: true,
      isListening: false,
      voiceTurnInFlight: false,
      voiceSpeechActive: false,
      hasPendingReview: false,
      currentState: "idle",
    });
    expect(deadMicError.nextState).toBe("idle");

    // Non-disconnect error while mic is alive returns to listening
    const transientError = resolveVoiceErrorTransition({
      message: "Whisper transcription failed",
      active: true,
      isListening: true,
      voiceTurnInFlight: false,
      voiceSpeechActive: false,
      hasPendingReview: false,
      currentState: "transcribing",
    });
    expect(transientError.nextState).toBe("listening");
  });

  it("attempts mic reconnect once: clears banner on success and keeps device-error on failure without retrying", async () => {
    let calls = 0;
    let banner: "device-error" | null = "device-error";
    let state: "idle" | "listening" = "idle";
    let reportedError: string | null = null;

    // Failure case (mic still unplugged) -> calls startVoice once, keeps device-error + idle
    const okFail = await runMicReconnectAttempt({
      startVoice: async () => {
        calls += 1;
        throw new Error("No input device available");
      },
      onSuccess: () => {
        banner = null;
        state = "listening";
      },
      onFailure: (msg) => {
        banner = "device-error";
        state = "idle";
        reportedError = msg;
      },
    });
    expect(okFail).toBe(false);
    expect(calls).toBe(1);
    expect(banner).toBe("device-error");
    expect(state).toBe("idle");
    expect(reportedError).toBe("No input device available");

    // Success case (mic plugged back in) -> calls startVoice once, clears banner
    const okSuccess = await runMicReconnectAttempt({
      startVoice: async () => {
        calls += 1;
      },
      onSuccess: () => {
        banner = null;
        state = "listening";
      },
      onFailure: () => {
        banner = "device-error";
      },
    });
    expect(okSuccess).toBe(true);
    expect(calls).toBe(2);
    expect(banner).toBeNull();
    expect(state).toBe("listening");
  });

  it("surfaces TTS timeout errors while keeping user-initiated aborts silent", () => {
    const vvTimeout = new Error("VOICEVOX synthesis timed out after 30s");
    const sbv2Timeout = new Error("SBV2 synthesis timed out after 30s");
    const userAbort = new DOMException("Aborted", "AbortError");

    expect(formatVoiceTtsError(vvTimeout, false)).toBe(
      "VOICEVOX synthesis timed out after 30s"
    );
    expect(formatVoiceTtsError(sbv2Timeout, false)).toBe(
      "SBV2 synthesis timed out after 30s"
    );
    expect(formatVoiceTtsError(userAbort, false)).toBeNull();
    expect(formatVoiceTtsError(vvTimeout, true)).toBeNull();
  });
});
