import { useCallback, useEffect, useRef, useState } from "react";
import { useVADRecorder } from "@/hooks/useVADRecorder";
import { usePushToTalkHotkey } from "@/hooks/usePushToTalkHotkey";
import {
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  combineTranscriptParts,
  type VoiceConversationState,
} from "@/lib/voice-turn";
import { speak, stopCurrentAudio } from "@/services/tts";
import { getTranscriptionEngine } from "@/services/transcription";
import type { VoiceInputMode } from "@/services/voice-input";

export {
  POST_TTS_ECHO_GUARD_MS,
  VOICE_CONTINUATION_GRACE_MS,
  canFinalizeVoiceTurn,
  combineTranscriptParts,
  type VoiceConversationState,
};

export interface UseVoiceTurnControllerOptions {
  /** Whether voice capture/hotkeys are currently active on screen. */
  active: boolean;
  voiceInputMode: VoiceInputMode;
  ttsAvailable: boolean;
  /**
   * Called once a settled learner transcript is ready to send to the LLM.
   * Return the assistant response text to speak via TTS, or undefined if none.
   */
  onSubmitTurn: (transcript: string) => Promise<string | undefined>;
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
  ttsAvailable,
  onSubmitTurn,
  onError,
}: UseVoiceTurnControllerOptions) {
  const [conversationState, setConversationState] =
    useState<VoiceConversationState>("idle");
  const [amplitude, setAmplitude] = useState(0);

  const activeRef = useRef(active);
  const ttsAvailableRef = useRef(ttsAvailable);
  const onSubmitTurnRef = useRef(onSubmitTurn);
  const onErrorRef = useRef(onError);

  const sessionTokenRef = useRef(0);
  const replaySeqRef = useRef(0);
  const conversationStateRef = useRef<VoiceConversationState>("idle");
  const voiceTurnInFlightRef = useRef(false);
  const voiceSpeechActiveRef = useRef(false);
  const pendingTranscriptPartsRef = useRef<string[]>([]);
  const pendingTranscriptionsRef = useRef(0);
  const continuationElapsedRef = useRef(false);
  const continuationTimerRef = useRef<number | null>(null);

  // Refs for VAD controls so callbacks can pause/resume synchronously without waiting for React effects.
  const pauseVADRef = useRef<() => void>(() => {});
  const resumeVADRef = useRef<() => void>(() => {});
  const isListeningRef = useRef(false);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    ttsAvailableRef.current = ttsAvailable;
  }, [ttsAvailable]);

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

  const resetPendingTurn = useCallback(() => {
    clearContinuationTimer();
    voiceSpeechActiveRef.current = false;
    pendingTranscriptPartsRef.current = [];
    pendingTranscriptionsRef.current = 0;
    continuationElapsedRef.current = false;
    voiceTurnInFlightRef.current = false;
  }, [clearContinuationTimer]);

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
        console.error("TTS error:", err);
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

  const respondToVoiceTurn = useCallback(
    async (transcript: string, token: number) => {
      try {
        const replyText = await onSubmitTurnRef.current(transcript);
        if (sessionTokenRef.current !== token) return;

        if (replyText && ttsAvailableRef.current) {
          await speakWithEchoGuard(replyText, token);
        }
      } finally {
        if (sessionTokenRef.current === token) {
          voiceTurnInFlightRef.current = false;
          setAmplitude(0);
          if (activeRef.current) {
            resumeVADRef.current();
            setStateSync("listening");
          } else {
            setStateSync("idle");
          }
        }
      }
    },
    [setStateSync, speakWithEchoGuard]
  );

  const finalizePendingVoiceTurn = useCallback(() => {
    const token = sessionTokenRef.current;
    if (
      !canFinalizeVoiceTurn({
        isInactive: !activeRef.current,
        turnInFlight: voiceTurnInFlightRef.current,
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
    pendingTranscriptPartsRef.current = [];

    if (!transcript) {
      setStateSync("listening");
      return;
    }

    voiceTurnInFlightRef.current = true;
    pauseVADRef.current();
    setStateSync("thinking");
    void respondToVoiceTurn(transcript, token);
  }, [clearContinuationTimer, respondToVoiceTurn, setStateSync]);

  const scheduleVoiceTurnFinalization = useCallback(() => {
    clearContinuationTimer();
    continuationElapsedRef.current = false;
    continuationTimerRef.current = window.setTimeout(() => {
      continuationTimerRef.current = null;
      continuationElapsedRef.current = true;
      finalizePendingVoiceTurn();
    }, VOICE_CONTINUATION_GRACE_MS);
  }, [clearContinuationTimer, finalizePendingVoiceTurn]);

  const handleVoiceTranscription = useCallback((transcript: string) => {
    if (!activeRef.current || voiceTurnInFlightRef.current) return;
    const trimmed = transcript.trim();
    if (trimmed) {
      pendingTranscriptPartsRef.current.push(trimmed);
    }
  }, []);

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
    beginPushToTalk,
    endPushToTalk,
  } = useVADRecorder({
    recordingMode: voiceInputMode,
    onSpeechStart: () => {
      voiceSpeechActiveRef.current = true;
      continuationElapsedRef.current = false;
      clearContinuationTimer();

      if (conversationStateRef.current === "speaking") {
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
    onError: (message) => {
      onErrorRef.current?.(message);
      if (
        activeRef.current &&
        !voiceTurnInFlightRef.current &&
        !voiceSpeechActiveRef.current
      ) {
        setStateSync("listening");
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

  const pushToTalkDisabled =
    conversationState !== "listening" || !isListening || isPushToTalkFinalizing;

  usePushToTalkHotkey({
    enabled: active && voiceInputMode === "push-to-talk",
    disabled: pushToTalkDisabled,
    onPressStart: () => void beginPushToTalk(),
    onPressEnd: () => void endPushToTalk(),
  });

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
    [resetPendingTurn, setStateSync, startVAD]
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
    resetPendingTurn();
    pauseVADRef.current();
    stopCurrentAudio();
    setStateSync("idle");
    setAmplitude(0);
  }, [resetPendingTurn, setStateSync]);

  const stopVoice = useCallback(async () => {
    sessionTokenRef.current += 1;
    resetPendingTurn();
    stopCurrentAudio();
    await stopVAD();
    setStateSync("idle");
    setAmplitude(0);
  }, [resetPendingTurn, setStateSync, stopVAD]);

  const replayMessageAudio = useCallback(
    async (text: string) => {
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
        });
        if (shouldResumeAfterReplay && sessionTokenRef.current === token && replaySeqRef.current === seq) {
          await waitEchoGuard(token);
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

  // Clean up timers and stop active playback if the hosting screen unmounts mid-session.
  useEffect(() => {
    return () => {
      sessionTokenRef.current += 1;
      clearContinuationTimer();
      stopCurrentAudio();
    };
  }, [clearContinuationTimer]);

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
    beginPushToTalk,
    endPushToTalk,
    startVoice,
    pauseVoice,
    stopVoice,
    resumeListening,
    speakWithEchoGuard,
    replayMessageAudio,
    resetPendingTurn,
    setConversationState: setStateSync,
  };
}
