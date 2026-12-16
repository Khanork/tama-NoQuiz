import { useState, useEffect, useRef, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { base64ToFloat32PCM } from "@/services/audio-utils";
import { transcribeAudio, getTranscriptionEngine } from "@/services/transcription";
import type { VoiceInputMode } from "@/services/voice-input";
import type { AsrConfidence } from "@/types";

export interface AudioQualityPayload {
  clippingRatio: number;
  isClipping: boolean;
}

export interface ListenerBinding<T = unknown> {
  event: string;
  handler: (event: { payload: T }) => void;
}

/**
 * Registers a list of Tauri event listeners sequentially while checking `isStale()`
 * after every `await`. If the component unmounts or a newer start/stop invalidates
 * this run mid-flight, every already-registered listener is immediately cleaned up
 * and `null` is returned so no listeners ever leak.
 */
export async function registerListenersSafely(
  bindings: ListenerBinding<never>[],
  listenFn: <T>(
    event: string,
    handler: (event: { payload: T }) => void
  ) => Promise<UnlistenFn>,
  isStale: () => boolean
): Promise<UnlistenFn[] | null> {
  const unlisteners: UnlistenFn[] = [];
  const cleanup = () => {
    for (const unlisten of unlisteners) {
      unlisten();
    }
    unlisteners.length = 0;
  };

  try {
    for (const binding of bindings) {
      if (isStale()) {
        cleanup();
        return null;
      }
      const unlisten = await listenFn(binding.event, binding.handler);
      if (isStale()) {
        unlisten();
        cleanup();
        return null;
      }
      unlisteners.push(unlisten);
    }
    return unlisteners;
  } catch (err) {
    cleanup();
    throw err;
  }
}

interface UseVADRecorderOptions {
  recordingMode?: VoiceInputMode;
  initialPrompt?: string;
  allowPromptMatch?: boolean;
  onSpeechStart?: () => void;
  onSpeechEnd?: () => void;
  onSpeechCancelled?: () => void;
  onTranscriptionStart?: () => void;
  onTranscription?: (text: string, confidence?: AsrConfidence) => void;
  onTranscriptionSettled?: () => void;
  onAudioClip?: (pcm: Float32Array, sampleRate: number) => void;
  onAmplitude?: (amplitude: number) => void;
  onAudioQuality?: (quality: AudioQualityPayload) => void;
  onError?: (message: string) => void;
}

interface UseVADRecorderReturn {
  isListening: boolean;
  isSpeaking: boolean;
  isSupported: boolean;
  isLoading: boolean;
  error: string | null;
  start: (options?: { requireWhisperLoaded?: boolean }) => Promise<void>;
  stop: () => Promise<void>;
  pause: () => void;
  resume: () => void;
  isPushToTalkActive: boolean;
  isPushToTalkFinalizing: boolean;
  beginPushToTalk: (options?: { resumeIfPaused?: boolean }) => Promise<void>;
  endPushToTalk: () => Promise<void>;
}

interface AudioSegmentPayload {
  audioBase64: string;
  sampleRate: number;
}

/**
 * Voice activity detection powered by Rust-native cpal + Silero VAD.
 * No browser audio APIs -- all capture and detection happens in the Rust backend.
 */
export function useVADRecorder(
  options: UseVADRecorderOptions = {}
): UseVADRecorderReturn {
  const {
    initialPrompt,
    allowPromptMatch = false,
    onSpeechStart,
    onSpeechEnd,
    onSpeechCancelled,
    onTranscriptionStart,
    onTranscription,
    onTranscriptionSettled,
    onAudioClip,
    onAmplitude,
    onAudioQuality,
    onError,
  } = options;
  const recordingMode = options.recordingMode ?? "automatic";

  const [isListening, setIsListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isPushToTalkActive, setIsPushToTalkActive] = useState(false);
  const [isPushToTalkFinalizing, setIsPushToTalkFinalizing] = useState(false);

  const mountedRef = useRef(true);
  const isListeningRef = useRef(false);
  const startSeqRef = useRef(0);
  const activeStartPromiseRef = useRef<Promise<void> | null>(null);
  const isPausedRef = useRef(false);
  const isPushToTalkActiveRef = useRef(false);
  const pushToTalkCommandRef = useRef<Promise<void>>(Promise.resolve());
  const transcriptionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pushToTalkFinalizingTimeoutRef = useRef<number | null>(null);
  const unlistenersRef = useRef<UnlistenFn[]>([]);

  const onSpeechStartRef = useRef(onSpeechStart);
  const onSpeechEndRef = useRef(onSpeechEnd);
  const onSpeechCancelledRef = useRef(onSpeechCancelled);
  const onTranscriptionStartRef = useRef(onTranscriptionStart);
  const onTranscriptionRef = useRef(onTranscription);
  const onTranscriptionSettledRef = useRef(onTranscriptionSettled);
  const onAudioClipRef = useRef(onAudioClip);
  const onAmplitudeRef = useRef(onAmplitude);
  const onAudioQualityRef = useRef(onAudioQuality);
  const onErrorRef = useRef(onError);
  const initialPromptRef = useRef(initialPrompt);
  const allowPromptMatchRef = useRef(allowPromptMatch);

  useEffect(() => {
    allowPromptMatchRef.current = allowPromptMatch;
  }, [allowPromptMatch]);

  useEffect(() => {
    initialPromptRef.current = initialPrompt;
    if (isListening) {
      invoke("set_voice_initial_prompt", {
        initialPrompt: initialPrompt ?? null,
      }).catch(() => {});
    }
  }, [initialPrompt, isListening]);

  useEffect(() => {
    onSpeechStartRef.current = onSpeechStart;
    onSpeechEndRef.current = onSpeechEnd;
    onSpeechCancelledRef.current = onSpeechCancelled;
    onTranscriptionStartRef.current = onTranscriptionStart;
    onTranscriptionRef.current = onTranscription;
    onTranscriptionSettledRef.current = onTranscriptionSettled;
    onAudioClipRef.current = onAudioClip;
    onAmplitudeRef.current = onAmplitude;
    onAudioQualityRef.current = onAudioQuality;
    onErrorRef.current = onError;
  }, [
    onSpeechStart,
    onSpeechEnd,
    onSpeechCancelled,
    onTranscriptionStart,
    onTranscription,
    onTranscriptionSettled,
    onAudioClip,
    onAmplitude,
    onAudioQuality,
    onError,
  ]);

  const clearPushToTalkFinalizing = useCallback(() => {
    if (pushToTalkFinalizingTimeoutRef.current !== null) {
      window.clearTimeout(pushToTalkFinalizingTimeoutRef.current);
      pushToTalkFinalizingTimeoutRef.current = null;
    }
    setIsPushToTalkFinalizing(false);
  }, []);

  const removeListeners = useCallback(async () => {
    for (const unlisten of unlistenersRef.current) {
      unlisten();
    }
    unlistenersRef.current = [];
  }, []);

  const start = useCallback(async (startOptions?: { requireWhisperLoaded?: boolean }) => {
    if (!mountedRef.current || isListeningRef.current) return;
    if (activeStartPromiseRef.current) {
      return activeStartPromiseRef.current;
    }

    const seq = ++startSeqRef.current;
    const isStale = () => !mountedRef.current || startSeqRef.current !== seq;

    const runStart = async () => {
      setIsLoading(true);
      setError(null);

      const unlisteners: UnlistenFn[] = [];
      const cleanupLocalListeners = () => {
        for (const unlisten of unlisteners) {
          unlisten();
        }
        unlisteners.length = 0;
      };
      const registerListener = async <T,>(
        eventName: string,
        handler: (event: { payload: T }) => void
      ): Promise<boolean> => {
        const unlisten = await listen<T>(eventName, handler);
        if (isStale()) {
          unlisten();
          return false;
        }
        unlisteners.push(unlisten);
        return true;
      };

      try {
        if (
          !(await registerListener("voice-speech-start", () => {
            if (!isPausedRef.current) {
              setIsSpeaking(true);
              onSpeechStartRef.current?.();
            }
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener("voice-speech-end", () => {
            setIsSpeaking(false);
            clearPushToTalkFinalizing();
            if (!isPausedRef.current) {
              onSpeechEndRef.current?.();
            }
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener("voice-speech-cancelled", () => {
            setIsSpeaking(false);
            clearPushToTalkFinalizing();
            onAmplitudeRef.current?.(0);
            if (!isPausedRef.current) {
              onSpeechCancelledRef.current?.();
            }
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        // Local Whisper path: Rust keeps PCM in memory, transcribes directly,
        // and emits only text/confidence/status events (zero Base64 round-trip).
        if (
          !(await registerListener("voice-transcription-start", () => {
            onTranscriptionStartRef.current?.();
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener<{ text: string; confidence?: AsrConfidence }>(
            "voice-transcription",
            (event) => {
              try {
                onTranscriptionRef.current?.(event.payload.text, event.payload.confidence);
              } finally {
                onTranscriptionSettledRef.current?.();
              }
            }
          ))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener<{ message: string }>("voice-transcription-error", (event) => {
            setError(event.payload.message);
            onErrorRef.current?.(event.payload.message);
            onTranscriptionSettledRef.current?.();
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        // Cloud Whisper path (OpenAI API): receives Base64 PCM from Rust and calls API.
        if (
          !(await registerListener<AudioSegmentPayload>("voice-audio-segment", (event) => {
            onTranscriptionStartRef.current?.();

            const transcriptionJob = transcriptionQueueRef.current.then(async () => {
              try {
                const pcm = base64ToFloat32PCM(event.payload.audioBase64);
                onAudioClipRef.current?.(pcm, event.payload.sampleRate || 16000);
                const text = await transcribeAudio(pcm, {
                  language: "ja",
                  prompt: initialPromptRef.current,
                });
                onTranscriptionRef.current?.(text, undefined);
              } catch (err) {
                const message =
                  err instanceof Error ? err.message : "Failed to transcribe audio";
                setError(message);
                onErrorRef.current?.(message);
              } finally {
                onTranscriptionSettledRef.current?.();
              }
            });

            // Preserve emission order so adjacent speech chunks are appended to the
            // learner's turn in the same order they were recorded.
            transcriptionQueueRef.current = transcriptionJob.catch(() => {});
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener<{ level: number }>("voice-amplitude", (event) => {
            if (!isPausedRef.current) {
              onAmplitudeRef.current?.(event.payload.level);
            }
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener<AudioQualityPayload>("voice-audio-quality", (event) => {
            onAudioQualityRef.current?.(event.payload);
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        if (
          !(await registerListener<{ message: string }>("voice-error", (event) => {
            setError(event.payload.message);
            if (event.payload.message.toLowerCase().includes("disconnected")) {
              isListeningRef.current = false;
              setIsListening(false);
              setIsSpeaking(false);
              void removeListeners();
            }
            onErrorRef.current?.(event.payload.message);
          }))
        ) {
          cleanupLocalListeners();
          return;
        }

        unlistenersRef.current = unlisteners;

        const transcribeLocally = getTranscriptionEngine() === "local";
        const requireWhisperLoaded =
          startOptions?.requireWhisperLoaded ?? transcribeLocally;
        await invoke("start_voice_session", {
          requireWhisperLoaded,
          transcribeLocally,
          recordingMode,
          language: "ja",
          initialPrompt: initialPromptRef.current ?? null,
          allowPromptMatch: allowPromptMatchRef.current,
        });

        if (isStale()) {
          await removeListeners();
          await invoke("stop_voice_session").catch(() => {});
          return;
        }

        isPausedRef.current = false;
        isListeningRef.current = true;
        setIsListening(true);
      } catch (err) {
        cleanupLocalListeners();
        await removeListeners();
        if (isStale()) {
          return;
        }
        console.error("Failed to start voice session:", err);
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        throw err instanceof Error ? err : new Error(msg);
      } finally {
        if (mountedRef.current) {
          setIsLoading(false);
        }
      }
    };

    const promise = runStart().finally(() => {
      if (activeStartPromiseRef.current === promise) {
        activeStartPromiseRef.current = null;
      }
    });
    activeStartPromiseRef.current = promise;
    return promise;
  }, [clearPushToTalkFinalizing, recordingMode, removeListeners]);

  const queuePushToTalkCommand = useCallback(
    (command: string, args?: Record<string, unknown>) => {
      const queued = pushToTalkCommandRef.current.then(() =>
        args ? invoke<void>(command, args) : invoke<void>(command)
      );
      pushToTalkCommandRef.current = queued.catch(() => {});
      return queued;
    },
    []
  );

  const beginPushToTalk = useCallback(
    async (options?: { resumeIfPaused?: boolean }) => {
      if (
        recordingMode !== "push-to-talk" ||
        !isListening ||
        isPushToTalkActiveRef.current ||
        isPushToTalkFinalizing
      ) {
        return;
      }

      if (options?.resumeIfPaused) {
        isPausedRef.current = false;
      }
      isPushToTalkActiveRef.current = true;
      setIsPushToTalkActive(true);
      setError(null);

      try {
        await queuePushToTalkCommand("begin_push_to_talk", {
          resumeIfPaused: Boolean(options?.resumeIfPaused),
        });
      } catch (err) {
        isPushToTalkActiveRef.current = false;
        setIsPushToTalkActive(false);
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onErrorRef.current?.(message);
      }
    },
    [isListening, isPushToTalkFinalizing, queuePushToTalkCommand, recordingMode]
  );

  const endPushToTalk = useCallback(async () => {
    if (recordingMode !== "push-to-talk" || !isPushToTalkActiveRef.current) {
      return;
    }

    isPushToTalkActiveRef.current = false;
    setIsPushToTalkActive(false);
    setIsPushToTalkFinalizing(true);
    pushToTalkFinalizingTimeoutRef.current = window.setTimeout(() => {
      pushToTalkFinalizingTimeoutRef.current = null;
      setIsPushToTalkFinalizing(false);
    }, 1500);

    try {
      await queuePushToTalkCommand("end_push_to_talk");
    } catch (err) {
      clearPushToTalkFinalizing();
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onErrorRef.current?.(message);
    }
  }, [clearPushToTalkFinalizing, queuePushToTalkCommand, recordingMode]);

  const stop = useCallback(async () => {
    startSeqRef.current += 1;
    isListeningRef.current = false;
    try {
      await invoke("stop_voice_session");
    } catch (err) {
      console.error("Error stopping voice session:", err);
    }
    await removeListeners();
    isPausedRef.current = false;
    isPushToTalkActiveRef.current = false;
    if (mountedRef.current) {
      setIsPushToTalkActive(false);
      clearPushToTalkFinalizing();
      setIsListening(false);
      setIsSpeaking(false);
    }
  }, [clearPushToTalkFinalizing, removeListeners]);

  const pause = useCallback(() => {
    isPausedRef.current = true;
    isPushToTalkActiveRef.current = false;
    setIsPushToTalkActive(false);
    clearPushToTalkFinalizing();
    setIsSpeaking(false);
    onAmplitudeRef.current?.(0);
    // Tell Rust to discard all audio — the only reliable way to prevent
    // TTS audio feedback from being captured and transcribed
    invoke("pause_voice_session").catch(() => {});
  }, [clearPushToTalkFinalizing]);

  const resume = useCallback(() => {
    isPausedRef.current = false;
    invoke("resume_voice_session").catch(() => {});
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startSeqRef.current += 1;
      isListeningRef.current = false;
      if (pushToTalkFinalizingTimeoutRef.current !== null) {
        window.clearTimeout(pushToTalkFinalizingTimeoutRef.current);
      }
      for (const unlisten of unlistenersRef.current) {
        unlisten();
      }
      unlistenersRef.current = [];
      invoke("stop_voice_session").catch(() => {});
    };
  }, []);

  return {
    isListening,
    isSpeaking,
    isSupported: true,
    isLoading,
    error,
    start,
    stop,
    pause,
    resume,
    isPushToTalkActive,
    isPushToTalkFinalizing,
    beginPushToTalk,
    endPushToTalk,
  };
}
