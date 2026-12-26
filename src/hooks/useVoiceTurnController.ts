import { useCallback, useEffect, useRef, useState } from "react";
import { useVADRecorder } from "@/hooks/useVADRecorder";
import { usePushToTalkHotkey } from "@/hooks/usePushToTalkHotkey";
import {
  CONSECUTIVE_CLIPPING_TURNS_THRESHOLD,
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  canInterruptVoiceTurn,
  combineTranscriptParts,
  formatVoiceTtsError,
  isMissingJapaneseScript,
  isPushToTalkDisabled,
  mergeAsrConfidences,
  nextConsecutiveClippingCount,
  resolveVoiceErrorTransition,
  runMicReconnectAttempt,
  shouldReviewTranscript,
  type VoiceConversationState,
} from "@/lib/voice-turn";
import {
  createStreamingSpeaker,
  speak,
  stopCurrentAudio,
  type StreamingSpeaker,
} from "@/services/tts";
import { getTranscriptionEngine } from "@/services/transcription";
import {
  getConversationAccentPractice,
  getVoiceTranscriptReviewMode,
  type VoiceInputMode,
  type VoiceTranscriptReviewMode,
} from "@/services/voice-input";
import type { AsrConfidence } from "@/types";

export {
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  canInterruptVoiceTurn,
  combineTranscriptParts,
  isPushToTalkDisabled,
  type VoiceConversationState,
};

export interface VoiceTurnExecutionContext {
  signal: AbortSignal;
  /**
   * Push a completed sentence to the live streaming TTS pipeline while the LLM
   * is still generating. Automatically pauses VAD and enters "speaking" state
   * as soon as the first sentence audio begins playback.
   */
  speakSentence: (sentence: string) => void;
  ttsAvailable: boolean;
}

export interface VoiceTurnMetadata {
  asrConfidence?: AsrConfidence;
  rawAsrTranscript?: string;
}

export interface PendingVoiceReview {
  rawTranscript: string;
  confidence?: AsrConfidence;
}

export type AudioWarningKind = "clipping" | "device-error";

export interface UseVoiceTurnControllerOptions {
  /** Whether voice capture/hotkeys are currently active on screen. */
  active: boolean;
  voiceInputMode: VoiceInputMode;
  voiceTranscriptReviewMode?: VoiceTranscriptReviewMode;
  conversationAccentPractice?: boolean;
  ttsAvailable: boolean;
  /** Optional contextual Japanese prompt passed to Whisper to bias domain vocabulary. */
  initialPrompt?: string;
  /**
   * Called once a settled learner transcript is ready to send to the LLM.
   * May push sentences incrementally via `ctx.speakSentence(...)` during streaming,
   * or simply return the full response text for standard playback.
   */
  onSubmitTurn: (
    transcript: string,
    ctx: VoiceTurnExecutionContext,
    meta?: VoiceTurnMetadata
  ) => Promise<string | undefined>;
  onError?: (message: string) => void;
}

export interface StartVoiceOptions {
  startPaused?: boolean;
  initialState?: VoiceConversationState;
  requireWhisperLoaded?: boolean;
}

export function useVoiceTurnController({
  active,
  voiceInputMode,
  voiceTranscriptReviewMode,
  conversationAccentPractice,
  ttsAvailable,
  initialPrompt,
  onSubmitTurn,
  onError,
}: UseVoiceTurnControllerOptions) {
  const [conversationState, setConversationState] =
    useState<VoiceConversationState>("idle");
  const [amplitude, setAmplitude] = useState(0);
  const [pendingReview, setPendingReview] = useState<PendingVoiceReview | null>(null);
  const [audioWarning, setAudioWarning] = useState<AudioWarningKind | null>(null);
  const [isReconnectingMic, setIsReconnectingMic] = useState(false);

  const activeRef = useRef(active);
  const ttsAvailableRef = useRef(ttsAvailable);
  const reviewModeRef = useRef<VoiceTranscriptReviewMode>(
    voiceTranscriptReviewMode ?? getVoiceTranscriptReviewMode()
  );
  const accentPracticeRef = useRef<boolean>(
    conversationAccentPractice ?? getConversationAccentPractice()
  );
  const onSubmitTurnRef = useRef(onSubmitTurn);
  const onErrorRef = useRef(onError);

  const sessionTokenRef = useRef(0);
  const replaySeqRef = useRef(0);
  const activeTurnAbortRef = useRef<AbortController | null>(null);
  const conversationStateRef = useRef<VoiceConversationState>("idle");
  const voiceTurnInFlightRef = useRef(false);
  const voiceSpeechActiveRef = useRef(false);
  const pendingTranscriptPartsRef = useRef<string[]>([]);
  const pendingConfidencesRef = useRef<Array<AsrConfidence | undefined>>([]);
  const pendingTranscriptionsRef = useRef(0);
  const continuationElapsedRef = useRef(false);
  const continuationTimerRef = useRef<number | null>(null);
  const consecutiveClippingRef = useRef(0);
  const pendingReviewRef = useRef<PendingVoiceReview | null>(null);

  // Refs for VAD controls so callbacks can pause/resume synchronously without waiting for React effects.
  const pauseVADRef = useRef<() => void>(() => {});
  const resumeVADRef = useRef<() => void>(() => {});
  const isListeningRef = useRef(false);
  const reconnectingMicRef = useRef(false);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    ttsAvailableRef.current = ttsAvailable;
  }, [ttsAvailable]);

  useEffect(() => {
    reviewModeRef.current = voiceTranscriptReviewMode ?? getVoiceTranscriptReviewMode();
  }, [voiceTranscriptReviewMode]);

  useEffect(() => {
    accentPracticeRef.current =
      conversationAccentPractice ?? getConversationAccentPractice();
  }, [conversationAccentPractice]);

  useEffect(() => {
    onSubmitTurnRef.current = onSubmitTurn;
  }, [onSubmitTurn]);

  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const setStateSync = useCallback((next: VoiceConversationState) => {
    conversationStateRef.current = next;
    setConversationState(next);
  }, []);

  const clearContinuationTimer = useCallback(() => {
    if (continuationTimerRef.current !== null) {
      window.clearTimeout(continuationTimerRef.current);
      continuationTimerRef.current = null;
    }
  }, []);

  const abortActiveTurn = useCallback(() => {
    if (activeTurnAbortRef.current) {
      activeTurnAbortRef.current.abort();
      activeTurnAbortRef.current = null;
    }
  }, []);

  const setPendingReviewSync = useCallback((next: PendingVoiceReview | null) => {
    pendingReviewRef.current = next;
    setPendingReview(next);
  }, []);

  const resetPendingTurn = useCallback(() => {
    clearContinuationTimer();
    voiceSpeechActiveRef.current = false;
    pendingTranscriptPartsRef.current = [];
    pendingConfidencesRef.current = [];
    pendingTranscriptionsRef.current = 0;
    continuationElapsedRef.current = false;
    voiceTurnInFlightRef.current = false;
    setPendingReviewSync(null);
  }, [clearContinuationTimer, setPendingReviewSync]);

  const waitEchoGuard = useCallback(async (token: number) => {
    await new Promise((resolve) => window.setTimeout(resolve, POST_TTS_ECHO_GUARD_MS));
    return sessionTokenRef.current === token;
  }, []);

  const speakWithEchoGuard = useCallback(
    async (text: string, token = sessionTokenRef.current): Promise<boolean> => {
      if (!ttsAvailableRef.current || !text.trim()) {
        return sessionTokenRef.current === token;
      }

      // Pause capture synchronously before TTS starts so speaker output never loops into the mic.
      pauseVADRef.current();
      setStateSync("speaking");
      try {
        await speak(text, { onAmplitude: setAmplitude });
      } catch (err) {
        const ttsErrMsg = formatVoiceTtsError(err, sessionTokenRef.current !== token);
        if (ttsErrMsg) {
          console.error("TTS error:", err);
          onErrorRef.current?.(ttsErrMsg);
        }
      }

      if (sessionTokenRef.current !== token) {
        return false;
      }

      const stillValid = await waitEchoGuard(token);
      if (stillValid) {
        setAmplitude(0);
      }
      return stillValid;
    },
    [setStateSync, waitEchoGuard]
  );

  const executeStreamedVoiceTurn = useCallback(
    async (
      token: number,
      runTurn: (ctx: VoiceTurnExecutionContext) => Promise<string | undefined>
    ): Promise<boolean> => {
      abortActiveTurn();
      const turnAbort = new AbortController();
      activeTurnAbortRef.current = turnAbort;
      let speaker: StreamingSpeaker | null = null;
      let streamedSentenceCount = 0;

      const ctx: VoiceTurnExecutionContext = {
        signal: turnAbort.signal,
        ttsAvailable: ttsAvailableRef.current,
        speakSentence: (sentence: string) => {
          if (
            turnAbort.signal.aborted ||
            sessionTokenRef.current !== token ||
            !ttsAvailableRef.current ||
            !sentence.trim()
          ) {
            return;
          }
          if (!speaker) {
            pauseVADRef.current();
            speaker = createStreamingSpeaker({
              signal: turnAbort.signal,
              onAmplitude: setAmplitude,
              onFirstAudioStart: () => {
                if (sessionTokenRef.current === token && !turnAbort.signal.aborted) {
                  pauseVADRef.current();
                  setStateSync("speaking");
                }
              },
            });
          }
          streamedSentenceCount += 1;
          speaker.enqueue(sentence);
        },
      };

      let completedNormally = false;
      try {
        const replyText = await runTurn(ctx);
        const activeSpeaker = speaker as StreamingSpeaker | null;
        if (sessionTokenRef.current !== token || turnAbort.signal.aborted) {
          activeSpeaker?.abort();
          return false;
        }

        if (activeSpeaker && streamedSentenceCount > 0) {
          try {
            await activeSpeaker.finish();
          } catch (err) {
            const ttsErrMsg = formatVoiceTtsError(
              err,
              turnAbort.signal.aborted || sessionTokenRef.current !== token
            );
            if (ttsErrMsg) {
              console.error("TTS error:", err);
              onErrorRef.current?.(ttsErrMsg);
            }
          }
          if (sessionTokenRef.current !== token || turnAbort.signal.aborted) {
            return false;
          }
          completedNormally = true;
          if (activeSpeaker.hasStartedSpeaking) {
            const stillValid = await waitEchoGuard(token);
            if (stillValid) {
              setAmplitude(0);
            }
            return stillValid;
          }
          return true;
        }

        completedNormally = true;
        if (replyText && ttsAvailableRef.current) {
          return await speakWithEchoGuard(replyText, token);
        }

        return sessionTokenRef.current === token && !turnAbort.signal.aborted;
      } finally {
        const activeSpeaker = speaker as StreamingSpeaker | null;
        if (
          activeSpeaker &&
          (!completedNormally || turnAbort.signal.aborted || sessionTokenRef.current !== token)
        ) {
          activeSpeaker.abort();
        }
        if (activeTurnAbortRef.current === turnAbort) {
          activeTurnAbortRef.current = null;
        }
      }
    },
    [abortActiveTurn, setStateSync, speakWithEchoGuard, waitEchoGuard]
  );

  const respondToVoiceTurn = useCallback(
    async (transcript: string, token: number, meta?: VoiceTurnMetadata) => {
      try {
        await executeStreamedVoiceTurn(token, (ctx) =>
          onSubmitTurnRef.current(transcript, ctx, meta)
        );
      } finally {
        if (sessionTokenRef.current === token) {
          voiceTurnInFlightRef.current = false;
          setAmplitude(0);
          if (activeRef.current && isListeningRef.current) {
            resumeVADRef.current();
            setStateSync("listening");
          } else {
            setStateSync("idle");
          }
        }
      }
    },
    [executeStreamedVoiceTurn, setStateSync]
  );

  const finalizePendingVoiceTurn = useCallback(() => {
    const token = sessionTokenRef.current;
    if (
      !canFinalizeVoiceTurn({
        isInactive: !activeRef.current,
        turnInFlight: voiceTurnInFlightRef.current || pendingReviewRef.current !== null,
        speechActive: voiceSpeechActiveRef.current,
        continuationElapsed: continuationElapsedRef.current,
        pendingTranscriptions: pendingTranscriptionsRef.current,
      })
    ) {
      return;
    }

    clearContinuationTimer();
    continuationElapsedRef.current = false;

    const transcript = combineTranscriptParts(pendingTranscriptPartsRef.current);
    const confidence = mergeAsrConfidences(pendingConfidencesRef.current);
    pendingTranscriptPartsRef.current = [];
    pendingConfidencesRef.current = [];

    if (!transcript) {
      setStateSync("listening");
      return;
    }

    if (
      shouldReviewTranscript(
        reviewModeRef.current,
        confidence,
        accentPracticeRef.current,
        transcript
      )
    ) {
      const reviewConfidence =
        confidence && isMissingJapaneseScript(transcript)
          ? { ...confidence, lowConfidence: true }
          : confidence;
      pauseVADRef.current();
      setAmplitude(0);
      setPendingReviewSync({ rawTranscript: transcript, confidence: reviewConfidence });
      setStateSync("reviewing");
      return;
    }

    voiceTurnInFlightRef.current = true;
    pauseVADRef.current();
    setStateSync("thinking");
    void respondToVoiceTurn(transcript, token, { asrConfidence: confidence });
  }, [clearContinuationTimer, respondToVoiceTurn, setPendingReviewSync, setStateSync]);

  const confirmReview = useCallback(
    (editedText: string) => {
      const review = pendingReviewRef.current;
      if (!review || !activeRef.current) return;

      const trimmed = editedText.trim();
      setPendingReviewSync(null);
      if (!trimmed) {
        resumeVADRef.current();
        setStateSync("listening");
        return;
      }

      const wasEdited = trimmed !== review.rawTranscript.trim();
      const token = sessionTokenRef.current;
      voiceTurnInFlightRef.current = true;
      pauseVADRef.current();
      setStateSync("thinking");
      void respondToVoiceTurn(trimmed, token, {
        asrConfidence: wasEdited ? undefined : review.confidence,
        rawAsrTranscript: wasEdited ? review.rawTranscript : undefined,
      });
    },
    [respondToVoiceTurn, setPendingReviewSync, setStateSync]
  );

  const cancelReview = useCallback(() => {
    if (!pendingReviewRef.current) return;
    resetPendingTurn();
    setAmplitude(0);
    if (activeRef.current && isListeningRef.current) {
      resumeVADRef.current();
      setStateSync("listening");
    } else {
      setStateSync("idle");
    }
  }, [resetPendingTurn, setStateSync]);

  const reRecordReview = cancelReview;

  const dismissAudioWarning = useCallback(() => {
    consecutiveClippingRef.current = 0;
    setAudioWarning(null);
  }, []);

  const scheduleVoiceTurnFinalization = useCallback(() => {
    clearContinuationTimer();
    continuationElapsedRef.current = false;
    continuationTimerRef.current = window.setTimeout(() => {
      continuationTimerRef.current = null;
      continuationElapsedRef.current = true;
      finalizePendingVoiceTurn();
    }, VOICE_CONTINUATION_GRACE_MS);
  }, [clearContinuationTimer, finalizePendingVoiceTurn]);

  const handleVoiceTranscription = useCallback(
    (transcript: string, confidence?: AsrConfidence) => {
      if (!activeRef.current || voiceTurnInFlightRef.current || pendingReviewRef.current) return;
      const trimmed = transcript.trim();
      if (trimmed) {
        pendingTranscriptPartsRef.current.push(trimmed);
        pendingConfidencesRef.current.push(confidence);
      }
    },
    []
  );

  const {
    isListening,
    isSpeaking: isUserSpeaking,
    isLoading: vadLoading,
    error: vadError,
    start: startVAD,
    stop: stopVAD,
    pause: pauseVAD,
    resume: resumeVAD,
    isPushToTalkActive,
    isPushToTalkFinalizing,
    beginPushToTalk: rawBeginPushToTalk,
    endPushToTalk,
  } = useVADRecorder({
    recordingMode: voiceInputMode,
    initialPrompt,
    onSpeechStart: () => {
      voiceSpeechActiveRef.current = true;
      continuationElapsedRef.current = false;
      clearContinuationTimer();

      if (conversationStateRef.current === "speaking") {
        replaySeqRef.current += 1;
        abortActiveTurn();
        stopCurrentAudio();
        setStateSync("listening");
      } else if (!voiceTurnInFlightRef.current) {
        setStateSync("listening");
      }
    },
    onSpeechEnd: () => {
      voiceSpeechActiveRef.current = false;
      setStateSync("transcribing");

      if (voiceInputMode === "push-to-talk") {
        continuationElapsedRef.current = true;
      } else {
        scheduleVoiceTurnFinalization();
      }
    },
    onSpeechCancelled: () => {
      voiceSpeechActiveRef.current = false;
      if (
        pendingTranscriptPartsRef.current.length > 0 ||
        pendingTranscriptionsRef.current > 0
      ) {
        if (voiceInputMode === "push-to-talk") {
          continuationElapsedRef.current = true;
          finalizePendingVoiceTurn();
        } else {
          scheduleVoiceTurnFinalization();
        }
      } else if (!voiceTurnInFlightRef.current) {
        setStateSync("listening");
      }
    },
    onTranscriptionStart: () => {
      pendingTranscriptionsRef.current += 1;
      if (!voiceTurnInFlightRef.current) {
        setStateSync("transcribing");
      }
    },
    onTranscription: handleVoiceTranscription,
    onTranscriptionSettled: () => {
      pendingTranscriptionsRef.current = Math.max(
        0,
        pendingTranscriptionsRef.current - 1
      );
      finalizePendingVoiceTurn();
    },
    onAmplitude: setAmplitude,
    onAudioQuality: (quality) => {
      consecutiveClippingRef.current = nextConsecutiveClippingCount(
        consecutiveClippingRef.current,
        quality.isClipping
      );
      if (consecutiveClippingRef.current >= CONSECUTIVE_CLIPPING_TURNS_THRESHOLD) {
        setAudioWarning("clipping");
      }
    },
    onError: (message) => {
      if (/(audio|microphone|mic|stream|disconnected|device)/i.test(message)) {
        setAudioWarning("device-error");
      }
      const transition = resolveVoiceErrorTransition({
        message,
        active: activeRef.current,
        isListening: isListeningRef.current,
        voiceTurnInFlight: voiceTurnInFlightRef.current,
        voiceSpeechActive: voiceSpeechActiveRef.current,
        hasPendingReview: pendingReviewRef.current !== null,
        currentState: conversationStateRef.current,
      });
      if (transition.isDisconnected) {
        isListeningRef.current = false;
      }
      if (transition.shouldResetSpeechActive) {
        voiceSpeechActiveRef.current = false;
        clearContinuationTimer();
        continuationElapsedRef.current = false;
        setAmplitude(0);
      }
      if (transition.shouldClearPendingTurn) {
        pendingTranscriptPartsRef.current = [];
        pendingConfidencesRef.current = [];
        pendingTranscriptionsRef.current = 0;
      }
      onErrorRef.current?.(message);
      if (transition.nextState !== conversationStateRef.current) {
        setStateSync(transition.nextState);
      }
    },
  });

  useEffect(() => {
    pauseVADRef.current = pauseVAD;
  }, [pauseVAD]);

  useEffect(() => {
    resumeVADRef.current = resumeVAD;
  }, [resumeVAD]);

  useEffect(() => {
    isListeningRef.current = isListening;
  }, [isListening]);

  const canInterrupt = canInterruptVoiceTurn(conversationState);

  const interruptAI = useCallback((): boolean => {
    if (
      !activeRef.current ||
      (!canInterruptVoiceTurn(conversationStateRef.current) && !voiceTurnInFlightRef.current)
    ) {
      return false;
    }

    sessionTokenRef.current += 1;
    abortActiveTurn();
    stopCurrentAudio();
    resetPendingTurn();
    setAmplitude(0);
    if (isListeningRef.current) {
      resumeVADRef.current();
    }
    setStateSync("listening");
    return true;
  }, [abortActiveTurn, resetPendingTurn, setStateSync]);

  const beginPushToTalk = useCallback(async () => {
    if (
      canInterruptVoiceTurn(conversationStateRef.current) ||
      voiceTurnInFlightRef.current
    ) {
      sessionTokenRef.current += 1;
      abortActiveTurn();
      stopCurrentAudio();
      resetPendingTurn();
      setAmplitude(0);
      setStateSync("listening");
      await rawBeginPushToTalk({ resumeIfPaused: true });
      return;
    }

    await rawBeginPushToTalk();
  }, [abortActiveTurn, rawBeginPushToTalk, resetPendingTurn, setStateSync]);

  const pushToTalkDisabled = isPushToTalkDisabled({
    conversationState,
    isListening,
    isPushToTalkFinalizing,
  });

  usePushToTalkHotkey({
    enabled: active && voiceInputMode === "push-to-talk",
    disabled: pushToTalkDisabled,
    onPressStart: () => void beginPushToTalk(),
    onPressEnd: () => void endPushToTalk(),
  });

  // Escape shortcut to interrupt AI speech/generation and immediately reopen the mic.
  useEffect(() => {
    if (!active || !canInterrupt) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.repeat) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true']")
      ) {
        return;
      }
      event.preventDefault();
      interruptAI();
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, canInterrupt, interruptAI]);

  // Resume capture only after the current turn has fully returned to listening.
  // Speech-end and TTS transitions pause capture synchronously in their handlers.
  useEffect(() => {
    if (!active) return;
    if (conversationState === "listening" && isListening) {
      resumeVAD();
    }
  }, [active, conversationState, isListening, resumeVAD]);

  const startVoice = useCallback(
    async (options: StartVoiceOptions = {}): Promise<number> => {
      sessionTokenRef.current += 1;
      const token = sessionTokenRef.current;
      abortActiveTurn();
      resetPendingTurn();

      const nextState =
        options.initialState ?? (options.startPaused ? "thinking" : "listening");
      setStateSync(nextState);

      const requireWhisperLoaded =
        options.requireWhisperLoaded ?? getTranscriptionEngine() === "local";

      if (!isListeningRef.current) {
        await startVAD({ requireWhisperLoaded });
      }

      if (sessionTokenRef.current !== token) {
        return token;
      }

      if (options.startPaused) {
        pauseVADRef.current();
      } else {
        resumeVADRef.current();
      }

      return token;
    },
    [abortActiveTurn, resetPendingTurn, setStateSync, startVAD]
  );

  const resumeListening = useCallback(
    (expectedToken?: number) => {
      if (expectedToken !== undefined && sessionTokenRef.current !== expectedToken) {
        return;
      }
      setAmplitude(0);
      resumeVADRef.current();
      setStateSync("listening");
    },
    [setStateSync]
  );

  const pauseVoice = useCallback(() => {
    sessionTokenRef.current += 1;
    abortActiveTurn();
    resetPendingTurn();
    pauseVADRef.current();
    stopCurrentAudio();
    setStateSync("idle");
    setAmplitude(0);
  }, [abortActiveTurn, resetPendingTurn, setStateSync]);

  const stopVoice = useCallback(async () => {
    sessionTokenRef.current += 1;
    abortActiveTurn();
    resetPendingTurn();
    stopCurrentAudio();
    await stopVAD();
    setStateSync("idle");
    setAmplitude(0);
  }, [abortActiveTurn, resetPendingTurn, setStateSync, stopVAD]);

  const replayMessageAudio = useCallback(
    async (text: string, options?: { useVoiceTuning?: boolean }) => {
      const token = sessionTokenRef.current;
      const seq = ++replaySeqRef.current;
      const shouldResumeAfterReplay =
        activeRef.current &&
        isListeningRef.current &&
        !voiceTurnInFlightRef.current;

      if (isListeningRef.current) {
        pauseVADRef.current();
      }
      if (shouldResumeAfterReplay) {
        setStateSync("speaking");
      }

      try {
        await speak(text, {
          onAmplitude: shouldResumeAfterReplay ? setAmplitude : undefined,
          useVoiceTuning: options?.useVoiceTuning,
        });
        if (shouldResumeAfterReplay && sessionTokenRef.current === token && replaySeqRef.current === seq) {
          await waitEchoGuard(token);
        }
      } catch (err) {
        const ttsErrMsg = formatVoiceTtsError(
          err,
          sessionTokenRef.current !== token || replaySeqRef.current !== seq
        );
        if (ttsErrMsg) {
          console.error("TTS error:", err);
          onErrorRef.current?.(ttsErrMsg);
        }
      } finally {
        if (
          shouldResumeAfterReplay &&
          sessionTokenRef.current === token &&
          replaySeqRef.current === seq &&
          activeRef.current &&
          !voiceTurnInFlightRef.current
        ) {
          setAmplitude(0);
          resumeVADRef.current();
          setStateSync("listening");
        }
      }
    },
    [setStateSync, waitEchoGuard]
  );

  const reconnectMic = useCallback(async (): Promise<boolean> => {
    if (reconnectingMicRef.current) return false;
    reconnectingMicRef.current = true;
    setIsReconnectingMic(true);
    try {
      return await runMicReconnectAttempt({
        startVoice: () =>
          startVoice({
            startPaused: false,
            initialState: "listening",
            requireWhisperLoaded: getTranscriptionEngine() === "local",
          }),
        onSuccess: () => {
          setAudioWarning(null);
        },
        onFailure: (message) => {
          setAudioWarning("device-error");
          setStateSync("idle");
          onErrorRef.current?.(message);
        },
      });
    } finally {
      reconnectingMicRef.current = false;
      setIsReconnectingMic(false);
    }
  }, [setStateSync, startVoice]);

  // Clean up timers, abort in-flight streams, and stop active playback on unmount.
  useEffect(() => {
    return () => {
      sessionTokenRef.current += 1;
      abortActiveTurn();
      clearContinuationTimer();
      stopCurrentAudio();
    };
  }, [abortActiveTurn, clearContinuationTimer]);

  return {
    conversationState,
    amplitude,
    isListening,
    isUserSpeaking,
    vadLoading,
    vadError,
    isPushToTalkActive,
    isPushToTalkFinalizing,
    pushToTalkDisabled,
    canInterrupt,
    interruptAI,
    beginPushToTalk,
    endPushToTalk,
    startVoice,
    pauseVoice,
    stopVoice,
    resumeListening,
    speakWithEchoGuard,
    runStreamedVoiceTurn: executeStreamedVoiceTurn,
    replayMessageAudio,
    resetPendingTurn,
    setConversationState: setStateSync,
    pendingReview,
    confirmReview,
    reRecordReview,
    cancelReview,
    audioWarning,
    dismissAudioWarning,
    isReconnectingMic,
    reconnectMic,
  };
}
