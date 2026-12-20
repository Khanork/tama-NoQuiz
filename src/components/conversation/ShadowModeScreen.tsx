import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { JapaneseText } from "@/components/japanese/JapaneseText";
import { SentencePitchStrip } from "@/components/japanese/PitchAccentDiagram";
import { PushToTalkControl } from "@/components/conversation/PushToTalkControl";
import { SpeechRateControl } from "@/components/conversation/SpeechRateControl";
import { useShowFurigana } from "@/hooks/useShowFurigana";
import { useVADRecorder } from "@/hooks/useVADRecorder";
import { buildWhisperInitialPrompt } from "@/lib/whisper-prompt";
import { useI18n } from "@/i18n";
import { translateJapaneseText, translateJapaneseTextsBatch } from "@/services/claude";
import { float32PCMToWavBlob, getSupportedMimeType } from "@/services/audio-utils";
import { buildShadowSessionSenseiViewContext } from "@/services/sensei-context";
import { generateDailyStudyPlan } from "@/services/study-plan";
import {
  compareShadowAttemptByKana,
  getShadowPairs,
  summarizeShadowAttempts,
} from "@/services/shadow";
import {
  resolveShadowProgression,
  type ShadowProgressionPhase,
} from "@/services/shadow-progression";
import { initializeTTS, speak, stopCurrentAudio } from "@/services/tts";
import { getTranscriptionEngine } from "@/services/transcription";
import { getVoiceInputMode, type VoiceInputMode } from "@/services/voice-input";
import {
  lookupSentencePitchAccents,
  type SentencePitchToken,
} from "@/services/japanese";
import { getUserProfile, saveSession, updateUserProfile } from "@/services/storage";
import type {
  Scenario,
  ShadowAttempt,
  ShadowScript,
  SenseiViewContext,
  Session,
} from "@/types";
import { Loader2, LogOut, Mic, Play, RefreshCcw, RotateCcw, SkipForward, Square, Volume2 } from "lucide-react";

type ShadowPhase = ShadowProgressionPhase;

interface ShadowModeScreenProps {
  scenario: Scenario;
  script: ShadowScript;
  onRegenerateScript: () => Promise<ShadowScript>;
  onBackToPreview: () => void;
  onContextChange?: (context: SenseiViewContext) => void;
}

export function ShadowModeScreen({
  scenario,
  script,
  onRegenerateScript,
  onBackToPreview,
  onContextChange,
}: ShadowModeScreenProps) {
  const { locale, t } = useI18n();
  const [showFurigana, , toggleFurigana] = useShowFurigana();
  const pairs = useMemo(() => getShadowPairs(script), [script]);
  const [currentPairIndex, setCurrentPairIndex] = useState(0);
  const [phase, setPhase] = useState<ShadowPhase>("playing");
  const [attempts, setAttempts] = useState<ShadowAttempt[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isReplayingLine, setIsReplayingLine] = useState(false);
  const [isRegenerating, setIsRegenerating] = useState(false);
  const [ttsChecked, setTtsChecked] = useState(false);
  const [ttsReady, setTtsReady] = useState(false);
  const [showTranslations, setShowTranslations] = useState(false);
  const [showPitchAccent, setShowPitchAccent] = useState(true);
  const [sentencePitchTokens, setSentencePitchTokens] = useState<SentencePitchToken[]>([]);
  const [translations, setTranslations] = useState<Record<string, string>>({});
  const [translationErrors, setTranslationErrors] = useState<Record<string, string>>({});
  const [retryingTranslationKey, setRetryingTranslationKey] = useState<string | null>(null);
  const [isTranslatingAll, setIsTranslatingAll] = useState(false);
  const [voiceInputMode, setVoiceInputMode] = useState<VoiceInputMode>(getVoiceInputMode);
  const [recordedAudioUrl, setRecordedAudioUrl] = useState<string | null>(null);
  const [isPlayingUserRecording, setIsPlayingUserRecording] = useState(false);

  const currentPairIndexRef = useRef(0);
  const phaseRef = useRef<ShadowPhase>("playing");
  const turnEvalSeqRef = useRef(0);
  const sessionStartedAtRef = useRef(Date.now());
  const sessionSavedRef = useRef(false);
  const isListeningRef = useRef(false);
  const inFlightTranslationKeysRef = useRef<Set<string>>(new Set());
  const startVADRef = useRef<((options?: { requireWhisperLoaded?: boolean }) => Promise<void>) | null>(null);
  const pauseVADRef = useRef<() => void>(() => {});
  const resumeVADRef = useRef<() => void>(() => {});
  const recordedAudioUrlRef = useRef<string | null>(null);
  const userAudioPlayerRef = useRef<HTMLAudioElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const clipCaptureSeqRef = useRef(0);

  const currentPair = pairs[currentPairIndex] ?? null;
  const lastAttempt = attempts.at(-1) ?? null;

  useEffect(() => {
    const targetText = currentPair?.user.text?.trim() ?? "";
    if (!showPitchAccent || !targetText) {
      setSentencePitchTokens([]);
      return;
    }

    let cancelled = false;
    void lookupSentencePitchAccents(targetText)
      .then((tokens) => {
        if (!cancelled) {
          setSentencePitchTokens(tokens);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSentencePitchTokens([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [showPitchAccent, currentPair?.user.text]);
  const summary = useMemo(() => summarizeShadowAttempts(attempts), [attempts]);
  const passCount = useMemo(
    () => attempts.filter((attempt) => attempt.result === "close").length,
    [attempts]
  );
  const needsWorkCount = useMemo(
    () => attempts.filter((attempt) => attempt.result === "partial" || attempt.result === "off").length,
    [attempts]
  );
  const attemptByTurn = useMemo(
    () =>
      attempts.reduce<Record<number, ShadowAttempt>>((accumulator, attempt) => {
        accumulator[attempt.turnIndex] = attempt;
        return accumulator;
      }, {}),
    [attempts]
  );
  const progressValue = pairs.length > 0 ? ((Math.min(currentPairIndex + 1, pairs.length)) / pairs.length) * 100 : 0;
  const translationKey = useCallback(
    (turnIndex: number) => `${script.id}:${locale}:${turnIndex}`,
    [locale, script.id]
  );
  const assistantTranslationKey = translationKey(currentPairIndex * 2);
  const userTranslationKey = translationKey(currentPairIndex * 2 + 1);
  const assistantTranslation = translations[assistantTranslationKey];
  const assistantTranslationError = translationErrors[assistantTranslationKey];
  const userTranslation = translations[userTranslationKey];
  const userTranslationError = translationErrors[userTranslationKey];
  const assistantLineLabel = currentPair?.assistant.speakerLabel?.trim() || t("shadow.otherSpeakerLine");
  // Provide topic/focus vocabulary hints without leaking the exact expected learner
  // line into Whisper's prompt so shadowing assessment stays honest.
  const whisperInitialPrompt = useMemo(
    () =>
      buildWhisperInitialPrompt({
        scenarioTitleJa: scenario.title_ja,
        focusPhrases: script.focusPhrases,
      }),
    [scenario.title_ja, script.focusPhrases]
  );

  const stopUserRecordingPlayback = useCallback(() => {
    const player = userAudioPlayerRef.current;
    if (player) {
      player.pause();
      player.currentTime = 0;
      userAudioPlayerRef.current = null;
    }
    setIsPlayingUserRecording(false);
  }, []);

  const replaceRecordedAudioBlob = useCallback(
    (blob: Blob | null) => {
      stopUserRecordingPlayback();
      if (recordedAudioUrlRef.current) {
        URL.revokeObjectURL(recordedAudioUrlRef.current);
        recordedAudioUrlRef.current = null;
      }
      if (blob && blob.size > 0) {
        const nextUrl = URL.createObjectURL(blob);
        recordedAudioUrlRef.current = nextUrl;
        setRecordedAudioUrl(nextUrl);
      } else {
        setRecordedAudioUrl(null);
      }
    },
    [stopUserRecordingPlayback]
  );

  const stopClipCapture = useCallback((discard: boolean = false) => {
    clipCaptureSeqRef.current += 1;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") {
      if (discard) {
        recorder.ondataavailable = null;
        recorder.onstop = null;
      }
      try {
        recorder.stop();
      } catch {
        // Ignore recorder stop race
      }
    }
    if (discard) {
      recordedChunksRef.current = [];
      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
    }
  }, []);

  const startClipCapture = useCallback(() => {
    // Only run lightweight in-memory WebView MediaRecorder capture when local
    // Whisper is active (cloud Whisper already provides PCM via onAudioClip).
    if (
      getTranscriptionEngine() !== "local" ||
      typeof MediaRecorder === "undefined" ||
      !navigator.mediaDevices?.getUserMedia
    ) {
      return;
    }

    stopClipCapture(true);
    const seq = ++clipCaptureSeqRef.current;

    void navigator.mediaDevices
      .getUserMedia({ audio: true })
      .then((stream) => {
        if (clipCaptureSeqRef.current !== seq) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        mediaStreamRef.current = stream;
        recordedChunksRef.current = [];
        const mimeType = getSupportedMimeType();
        const recorder = mimeType
          ? new MediaRecorder(stream, { mimeType })
          : new MediaRecorder(stream);

        recorder.ondataavailable = (event) => {
          if (event.data.size > 0) {
            recordedChunksRef.current.push(event.data);
          }
        };
        recorder.onstop = () => {
          const chunks = recordedChunksRef.current;
          recordedChunksRef.current = [];
          const activeStream = mediaStreamRef.current;
          mediaStreamRef.current = null;
          activeStream?.getTracks().forEach((track) => track.stop());
          if (chunks.length > 0) {
            const blob = new Blob(chunks, {
              type: recorder.mimeType || mimeType || "audio/webm",
            });
            replaceRecordedAudioBlob(blob);
          }
        };
        mediaRecorderRef.current = recorder;
        recorder.start();
      })
      .catch(() => {
        // Silently ignore if WebView mic capture is unavailable alongside cpal.
      });
  }, [replaceRecordedAudioBlob, stopClipCapture]);

  const {
    isListening,
    isSpeaking: userIsSpeaking,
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
    initialPrompt: whisperInitialPrompt,
    allowPromptMatch: true,
    onSpeechStart: () => {
      if (phaseRef.current === "waiting") {
        startClipCapture();
      }
    },
    onSpeechEnd: () => {
      stopClipCapture(false);
      if (phaseRef.current === "waiting") {
        setPhase("transcribing");
      }
    },
    onSpeechCancelled: () => {
      stopClipCapture(true);
      if (phaseRef.current === "transcribing") {
        setPhase("waiting");
      }
    },
    onAudioClip: (pcm, sampleRate) => {
      try {
        const wavBlob = float32PCMToWavBlob(pcm, sampleRate);
        replaceRecordedAudioBlob(wavBlob);
      } catch {
        // Ignore WAV encoding errors
      }
    },
    onTranscription: (text) => {
      const turnIndex = currentPairIndexRef.current;
      const pair = pairs[turnIndex];
      if (!pair || (phaseRef.current !== "waiting" && phaseRef.current !== "transcribing")) {
        return;
      }

      if (!text.trim()) {
        if (phaseRef.current === "transcribing") {
          setPhase("waiting");
        }
        return;
      }

      pauseVADRef.current();
      const evalSeq = ++turnEvalSeqRef.current;
      const trimmedTranscript = text.trim();

      void compareShadowAttemptByKana(pair.user.text, trimmedTranscript).then((comparison) => {
        if (turnEvalSeqRef.current !== evalSeq || currentPairIndexRef.current !== turnIndex) {
          return;
        }
        const nextAttempt: ShadowAttempt = {
          turnIndex,
          expectedText: pair.user.text,
          transcript: trimmedTranscript,
          result: comparison.result,
          similarity: comparison.similarity,
          manualAdvance: false,
          timestamp: new Date().toISOString(),
        };
        setAttempts((prev) => [
          ...prev.filter((attempt) => attempt.turnIndex !== turnIndex),
          nextAttempt,
        ]);
        const progression = resolveShadowProgression(
          {
            currentPairIndex: turnIndex,
            phase: phaseRef.current,
          },
          "attempt-reviewed",
          pairs.length
        );
        setPhase(progression.phase);
      });
    },
    onAmplitude: () => {},
    onError: (message) => {
      stopClipCapture(true);
      setError(message);
      setPhase((prev) => (prev === "transcribing" ? "waiting" : prev));
    },
  });

  useEffect(() => {
    const syncVoiceInputMode = () => setVoiceInputMode(getVoiceInputMode());
    window.addEventListener("tama-config-changed", syncVoiceInputMode);
    return () => {
      window.removeEventListener("tama-config-changed", syncVoiceInputMode);
    };
  }, []);

  const handlePushToTalkStart = useCallback(() => {
    if (phaseRef.current !== "waiting") return;
    stopCurrentAudio();
    stopUserRecordingPlayback();
    startClipCapture();
    void beginPushToTalk({ resumeIfPaused: true });
  }, [beginPushToTalk, startClipCapture, stopUserRecordingPlayback]);

  const handlePushToTalkEnd = useCallback(() => {
    stopClipCapture(false);
    void endPushToTalk();
  }, [endPushToTalk, stopClipCapture]);

  useEffect(() => {
    if (voiceInputMode !== "push-to-talk") {
      return;
    }

    const isEditableTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      const tag = target.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || target.isContentEditable;
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.code !== "Space" ||
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isEditableTarget(event.target) ||
        phaseRef.current !== "waiting"
      ) {
        return;
      }
      event.preventDefault();
      handlePushToTalkStart();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== "Space" || isEditableTarget(event.target)) {
        return;
      }
      if (isPushToTalkActive) {
        event.preventDefault();
        handlePushToTalkEnd();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [handlePushToTalkEnd, handlePushToTalkStart, isPushToTalkActive, voiceInputMode]);

  useEffect(() => {
    currentPairIndexRef.current = currentPairIndex;
  }, [currentPairIndex]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  useEffect(() => {
    isListeningRef.current = isListening;
  }, [isListening]);

  useEffect(() => {
    startVADRef.current = startVAD;
  }, [startVAD]);

  useEffect(() => {
    pauseVADRef.current = pauseVAD;
  }, [pauseVAD]);

  useEffect(() => {
    resumeVADRef.current = resumeVAD;
  }, [resumeVAD]);

  const ensureTTSReady = useCallback(
    async (surfaceError: boolean = true): Promise<boolean> => {
      try {
        const result = await initializeTTS();
        setTtsChecked(true);
        setTtsReady(result.available);
        if (!result.available && surfaceError) {
          setError(t("shadow.voiceUnavailable"));
        }
        return result.available;
      } catch (err) {
        setTtsChecked(true);
        setTtsReady(false);
        if (surfaceError) {
          setError(err instanceof Error ? err.message : t("shadow.voiceUnavailable"));
        }
        return false;
      }
    },
    [t]
  );

  useEffect(() => {
    void ensureTTSReady(false);
  }, [ensureTTSReady]);

  useEffect(() => {
    if (!showTranslations) {
      return;
    }

    const missingTurns = script.turns
      .map((turn, index) => ({ turn, index }))
      .filter(({ index }) => {
        const key = translationKey(index);
        return (
          !translations[key] &&
          !translationErrors[key] &&
          !inFlightTranslationKeysRef.current.has(key)
        );
      });

    if (missingTurns.length === 0) {
      return;
    }

    let cancelled = false;
    setIsTranslatingAll(true);
    missingTurns.forEach(({ index }) => inFlightTranslationKeysRef.current.add(translationKey(index)));

    void translateJapaneseTextsBatch(
      missingTurns.map(({ turn }) => turn.text),
      locale
    )
      .then((translatedLines) => {
        missingTurns.forEach(({ index }) =>
          inFlightTranslationKeysRef.current.delete(translationKey(index))
        );
        if (cancelled) {
          return;
        }

        const nextTranslations: Record<string, string> = {};
        const nextErrors: Record<string, string> = {};
        missingTurns.forEach(({ index }, resultIndex) => {
          const key = translationKey(index);
          const translated = translatedLines[resultIndex]?.trim();
          if (translated) {
            nextTranslations[key] = translated;
          } else {
            nextErrors[key] = t("message.failedToTranslate");
          }
        });

        if (Object.keys(nextTranslations).length > 0) {
          setTranslations((prev) => ({ ...prev, ...nextTranslations }));
        }
        if (Object.keys(nextErrors).length > 0) {
          setTranslationErrors((prev) => ({ ...prev, ...nextErrors }));
        }
        setIsTranslatingAll(false);
      })
      .catch((err) => {
        missingTurns.forEach(({ index }) =>
          inFlightTranslationKeysRef.current.delete(translationKey(index))
        );
        if (cancelled) {
          return;
        }
        console.error("Shadow batch translation failed:", err);
        const nextErrors: Record<string, string> = {};
        missingTurns.forEach(({ index }) => {
          nextErrors[translationKey(index)] = t("message.failedToTranslate");
        });
        setTranslationErrors((prev) => ({ ...prev, ...nextErrors }));
        setIsTranslatingAll(false);
      });

    return () => {
      cancelled = true;
    };
  }, [locale, script.turns, showTranslations, t, translationErrors, translationKey, translations]);

  const handleRetryTranslation = useCallback(
    async (turnIndex: number) => {
      const turn = script.turns[turnIndex];
      if (!turn) return;
      const key = translationKey(turnIndex);
      if (inFlightTranslationKeysRef.current.has(key)) return;

      inFlightTranslationKeysRef.current.add(key);
      setRetryingTranslationKey(key);
      setTranslationErrors((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });

      try {
        const translated = await translateJapaneseText(turn.text, locale);
        setTranslations((prev) => ({ ...prev, [key]: translated }));
      } catch (err) {
        console.error("Shadow translation retry failed:", err);
        setTranslationErrors((prev) => ({ ...prev, [key]: t("message.failedToTranslate") }));
      } finally {
        inFlightTranslationKeysRef.current.delete(key);
        setRetryingTranslationKey((current) => (current === key ? null : current));
      }
    },
    [locale, script.turns, t, translationKey]
  );

  const beginListening = useCallback(async () => {
    try {
      if (!isListeningRef.current) {
        await startVADRef.current?.({
          requireWhisperLoaded: getTranscriptionEngine() === "local",
        });
      } else {
        resumeVADRef.current();
      }
      setPhase("waiting");
    } catch (err) {
      setError(err instanceof Error ? err.message : t("shadow.voiceUnavailable"));
      setPhase("waiting");
    }
  }, [t]);

  const playAssistantLine = useCallback(
    async (line: string) => {
      pauseVADRef.current();
      setPhase("playing");
      stopCurrentAudio();
      try {
        const canPlayAudio = await ensureTTSReady();
        if (canPlayAudio) {
          await speak(line, { useVoiceTuning: false });
        }
      } catch (err) {
        console.error("Shadow TTS error:", err);
        setError(err instanceof Error ? err.message : t("shadow.replayFailed"));
      }
      await beginListening();
    },
    [beginListening, ensureTTSReady, t]
  );

  const startPair = useCallback(
    async (index: number) => {
      turnEvalSeqRef.current += 1;
      stopClipCapture(true);
      replaceRecordedAudioBlob(null);
      const pair = pairs[index];
      if (!pair) {
        setPhase("complete");
        return;
      }

      setCurrentPairIndex(index);
      setError(null);
      await playAssistantLine(pair.assistant.text);
    },
    [pairs, playAssistantLine, replaceRecordedAudioBlob, stopClipCapture]
  );

  const handleRetryCurrentTurn = useCallback(async () => {
    if (!currentPair) return;
    turnEvalSeqRef.current += 1;
    stopCurrentAudio();
    stopUserRecordingPlayback();
    stopClipCapture(true);
    replaceRecordedAudioBlob(null);
    setError(null);
    setAttempts((prev) => prev.filter((attempt) => attempt.turnIndex !== currentPairIndex));
    await beginListening();
  }, [
    beginListening,
    currentPair,
    currentPairIndex,
    replaceRecordedAudioBlob,
    stopClipCapture,
    stopUserRecordingPlayback,
  ]);

  const handleToggleUserRecordingPlayback = useCallback(() => {
    if (!recordedAudioUrl) return;
    if (isPlayingUserRecording) {
      stopUserRecordingPlayback();
      return;
    }

    stopCurrentAudio();
    pauseVADRef.current();
    const audio = new Audio(recordedAudioUrl);
    userAudioPlayerRef.current = audio;
    setIsPlayingUserRecording(true);
    const cleanup = () => {
      if (userAudioPlayerRef.current === audio) {
        userAudioPlayerRef.current = null;
      }
      setIsPlayingUserRecording(false);
    };
    audio.onended = cleanup;
    audio.onerror = cleanup;
    void audio.play().catch(cleanup);
  }, [isPlayingUserRecording, recordedAudioUrl, stopUserRecordingPlayback]);

  const moveToNextTurn = useCallback(async () => {
    stopCurrentAudio();
    stopUserRecordingPlayback();
    const progression = resolveShadowProgression(
      {
        currentPairIndex,
        phase,
      },
      "continue",
      pairs.length
    );

    if (progression.phase === "complete") {
      pauseVADRef.current();
      setPhase("complete");
      return;
    }

    if (progression.currentPairIndex !== currentPairIndex) {
      await startPair(progression.currentPairIndex);
    }
  }, [currentPairIndex, pairs.length, phase, startPair, stopUserRecordingPlayback]);

  const handleManualAdvance = useCallback(async () => {
    if (!currentPair) return;

    turnEvalSeqRef.current += 1;
    stopClipCapture(true);
    replaceRecordedAudioBlob(null);
    pauseVADRef.current();
    setAttempts((prev) => [
      ...prev.filter((attempt) => attempt.turnIndex !== currentPairIndex),
      {
        turnIndex: currentPairIndex,
        expectedText: currentPair.user.text,
        transcript: "",
        result: "skipped",
        similarity: 0,
        manualAdvance: true,
        timestamp: new Date().toISOString(),
      },
    ]);

    if (currentPairIndex + 1 >= pairs.length) {
      setPhase("complete");
      return;
    }

    await startPair(currentPairIndex + 1);
  }, [currentPair, currentPairIndex, pairs.length, replaceRecordedAudioBlob, startPair, stopClipCapture]);

  const replayAssistantAudio = useCallback(async () => {
    if (!currentPair) return;

    const shouldResumeListening = phaseRef.current === "waiting";
    pauseVADRef.current();
    stopUserRecordingPlayback();
    setIsReplayingLine(true);
    try {
      stopCurrentAudio();
      const canPlayAudio = await ensureTTSReady();
      if (!canPlayAudio) {
        return;
      }
      await speak(currentPair.assistant.text, { useVoiceTuning: false });
    } catch (err) {
      console.error("Replay error:", err);
      setError(err instanceof Error ? err.message : t("shadow.replayFailed"));
    } finally {
      if (shouldResumeListening) {
        resumeVADRef.current();
      }
      setIsReplayingLine(false);
    }
  }, [currentPair, ensureTTSReady, stopUserRecordingPlayback, t]);

  const resetSession = useCallback(async () => {
    sessionStartedAtRef.current = Date.now();
    sessionSavedRef.current = false;
    setAttempts([]);
    setCurrentPairIndex(0);
    setPhase("playing");
    setError(null);
    await startPair(0);
  }, [startPair]);

  useEffect(() => {
    void resetSession();

    return () => {
      stopCurrentAudio();
      stopUserRecordingPlayback();
      stopClipCapture(true);
      if (recordedAudioUrlRef.current) {
        URL.revokeObjectURL(recordedAudioUrlRef.current);
        recordedAudioUrlRef.current = null;
      }
      void stopVAD();
    };
  }, [resetSession, script.id, stopClipCapture, stopUserRecordingPlayback, stopVAD]);

  useEffect(() => {
    const pair = pairs[currentPairIndex] ?? null;

    if (phase === "complete") {
      onContextChange?.(
        buildShadowSessionSenseiViewContext({
          scenario,
          locale,
          script,
          currentTurnNumber: pairs.length,
          totalTurns: pairs.length,
          phase: "complete",
        })
      );
      return;
    }

    if (!pair) return;

    onContextChange?.(
      buildShadowSessionSenseiViewContext({
        scenario,
        locale,
        script,
        currentTurnNumber: currentPairIndex + 1,
        totalTurns: pairs.length,
        phase,
        currentAssistantLine: pair.assistant.text,
        currentUserLine: pair.user.text,
        lastAttempt:
          lastAttempt?.turnIndex === currentPairIndex ? lastAttempt : null,
      })
    );
  }, [currentPairIndex, lastAttempt, locale, onContextChange, pairs, phase, scenario, script]);

  useEffect(() => {
    if (phase !== "complete" || sessionSavedRef.current) {
      return;
    }

    sessionSavedRef.current = true;
    void (async () => {
      const endTime = Date.now();
      const durationSeconds = Math.max(1, Math.round((endTime - sessionStartedAtRef.current) / 1000));
      const startedAt = new Date(sessionStartedAtRef.current);
      const messages = script.turns.map((turn, index) => ({
        id: `${script.id}-${index}`,
        role: turn.speaker,
        content: turn.text,
        timestamp: new Date(startedAt.getTime() + index * 1000).toISOString(),
      }));

      const session: Session = {
        id: crypto.randomUUID(),
        date: new Date().toISOString(),
        scenario,
        messages,
        feedback: null,
        duration_seconds: durationSeconds,
        run_mode: "shadow",
      };

      await saveSession(session);
      const profile = await getUserProfile();
      await updateUserProfile({
        total_sessions: profile.total_sessions + 1,
      });
      void generateDailyStudyPlan().catch((error) => {
        console.error("Failed to refresh daily study plan after shadow session:", error);
      });
    })().catch((err) => {
      console.error("Failed to save shadow session:", err);
      setError(err instanceof Error ? err.message : t("shadow.saveFailed"));
    });
  }, [phase, scenario, script, t]);

  const handleRegenerate = async () => {
    setIsRegenerating(true);
    setError(null);
    try {
      await onRegenerateScript();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("shadow.generateFailed"));
    } finally {
      setIsRegenerating(false);
    }
  };

  if (phase === "complete") {
    return (
      <div className="h-full overflow-y-auto p-4">
        <div className="mx-auto flex min-h-full w-full max-w-2xl items-start justify-center py-4">
          <Card className="w-full">
            <CardHeader>
              <div className="flex items-center justify-between gap-2">
                <CardTitle>{t("shadow.summaryTitle")}</CardTitle>
                <Button
                  type="button"
                  variant={showFurigana ? "secondary" : "outline"}
                  size="sm"
                  onClick={toggleFurigana}
                  title={showFurigana ? t("furigana.hide") : t("furigana.show")}
                  className="h-7 px-2.5 text-xs shrink-0"
                >
                  ふりがな
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="grid gap-3 sm:grid-cols-4">
                <SummaryMetric label={t("shadow.linesCompleted")} value={String(pairs.length)} />
                <SummaryMetric label={t("shadow.resultPass")} value={String(passCount)} />
                <SummaryMetric label={t("shadow.needsWorkCount")} value={String(needsWorkCount)} />
                <SummaryMetric label={t("shadow.skippedLines")} value={String(summary.skipped)} />
              </div>

              <div className="space-y-3">
                <p className="text-sm font-medium">{t("shadow.dialogueReviewTitle")}</p>
                <div className="space-y-3">
                  {pairs.map((pair, index) => {
                    const attempt = attemptByTurn[index];
                    const reviewResult = getReviewResult(attempt);
                    const assistantLabel = pair.assistant.speakerLabel?.trim() || t("shadow.otherSpeakerLine");

                    return (
                      <div key={`${script.id}-review-${index}`} className="rounded-lg border bg-muted/20 p-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                          <span className="text-xs font-medium text-muted-foreground">
                            {t("shadow.progressLabel", { current: index + 1, total: pairs.length })}
                          </span>
                          <Badge variant={getReviewBadgeVariant(reviewResult)}>
                            {reviewResult === "pass"
                              ? t("shadow.resultPass")
                              : reviewResult === "skipped"
                                ? t("shadow.summarySkipped")
                                : t("shadow.needsWorkBadge")}
                          </Badge>
                        </div>
                        <div className="space-y-2 text-sm leading-relaxed">
                          <p>
                            <span className="font-medium">{assistantLabel}:</span>{" "}
                            <JapaneseText
                              text={pair.assistant.text}
                              showFurigana={showFurigana}
                              sourceSession="shadow"
                            />
                          </p>
                          <p>
                            <span className="font-medium">{t("shadow.yourLine")}:</span>{" "}
                            <JapaneseText
                              text={pair.user.text}
                              showFurigana={showFurigana}
                              sourceSession="shadow"
                            />
                          </p>
                          {attempt?.manualAdvance ? (
                            <p className="text-muted-foreground">{t("shadow.summarySkippedLine")}</p>
                          ) : attempt && reviewResult !== "pass" ? (
                            <div className="rounded-md bg-background/80 px-3 py-2 text-muted-foreground">
                              {attempt.transcript && (
                                <p>
                                  <span className="font-medium text-foreground">{t("shadow.youSaidLabel")}:</span>{" "}
                                  <JapaneseText
                                    text={attempt.transcript}
                                    showFurigana={showFurigana}
                                    sourceSession="shadow"
                                  />
                                </p>
                              )}
                              <p>
                                <span className="font-medium text-foreground">{t("shadow.tryInsteadLabel")}:</span>{" "}
                                <JapaneseText
                                  text={pair.user.text}
                                  showFurigana={showFurigana}
                                  sourceSession="shadow"
                                />
                              </p>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}

              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void resetSession()}>
                  <RefreshCcw className="mr-1 size-4" />
                  {t("shadow.replayScript")}
                </Button>
                <Button variant="outline" onClick={handleRegenerate} disabled={isRegenerating}>
                  {isRegenerating ? <Loader2 className="mr-1 size-4 animate-spin" /> : <RefreshCcw className="mr-1 size-4" />}
                  {t("shadow.regenerateScript")}
                </Button>
                <Button variant="ghost" onClick={onBackToPreview}>
                  {t("shadow.backToScenario")}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (!currentPair) {
    return (
      <div className="p-4">
        <Alert variant="destructive">
          <AlertDescription>{t("shadow.invalidScript")}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const currentAttempt = attemptByTurn[currentPairIndex];
  const currentReviewResult = currentAttempt ? getReviewResult(currentAttempt) : null;
  const currentScorePercent = currentAttempt ? Math.round(currentAttempt.similarity * 100) : null;

  return (
    <div className="h-full overflow-y-auto p-3">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-3 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={onBackToPreview}>
            <LogOut className="mr-1 size-4" />
            {t("shadow.endSession")}
          </Button>
          <Badge variant="accent">
            {t("shadow.progressLabel", { current: currentPairIndex + 1, total: pairs.length })}
          </Badge>
          <div className="ml-auto flex flex-wrap items-center gap-2">
            <SpeechRateControl />
            <Button
              type="button"
              variant={showFurigana ? "secondary" : "outline"}
              size="sm"
              onClick={toggleFurigana}
              title={showFurigana ? t("furigana.hide") : t("furigana.show")}
              className="h-8 rounded-full px-3 text-xs"
            >
              ふりがな
            </Button>
            <Button
              type="button"
              variant={showPitchAccent ? "secondary" : "outline"}
              size="sm"
              onClick={() => setShowPitchAccent((prev) => !prev)}
              title={showPitchAccent ? t("pitch.hide") : t("pitch.show")}
              className="h-8 rounded-full px-3 text-xs"
            >
              高低 {t("pitch.toggleLabel")}
            </Button>
            <label className="inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium">
              <input
                type="checkbox"
                className="size-4"
                checked={showTranslations}
                onChange={(event) => setShowTranslations(event.target.checked)}
              />
              <span>{t("shadow.showTranslations")}</span>
              {showTranslations && isTranslatingAll && (
                <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
              )}
            </label>
          </div>
          {(vadError || error) && (
            <span className="text-xs text-destructive">{vadError || error}</span>
          )}
        </div>

        <Progress value={progressValue} />

        <Card className="py-0">
          <CardHeader className="px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <CardTitle className="text-base">{assistantLineLabel}</CardTitle>
              <div className="flex items-center gap-2">
                {ttsChecked && !ttsReady && (
                  <Badge variant="destructive-soft">{t("shadow.voiceUnavailable")}</Badge>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={replayAssistantAudio}
                  disabled={isReplayingLine}
                >
                  {isReplayingLine ? <Loader2 className="mr-1 size-4 animate-spin" /> : <Volume2 className="mr-1 size-4" />}
                  {t("shadow.replayAudio")}
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="space-y-2 px-4 pb-4 pt-0">
            <p className="text-base sm:text-lg">
              <JapaneseText
                text={currentPair.assistant.text}
                showFurigana={showFurigana}
                sourceSession="shadow"
              />
            </p>
            {showTranslations && assistantTranslation && (
              <div className="rounded-md bg-muted/25 px-3 py-2 text-sm leading-relaxed text-muted-foreground">
                <p>
                  {assistantTranslation}
                </p>
              </div>
            )}
            {showTranslations && !assistantTranslation && assistantTranslationError && (
              <div className="flex items-center justify-between gap-2 rounded-md bg-muted/25 px-3 py-2 text-xs text-destructive">
                <span>{assistantTranslationError}</span>
                <button
                  type="button"
                  className="underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                  disabled={retryingTranslationKey === assistantTranslationKey}
                  onClick={() => void handleRetryTranslation(currentPairIndex * 2)}
                >
                  {t("common.retry")}
                </button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="py-0">
          <CardHeader className="px-4 py-3">
            <CardTitle className="text-base">{t("shadow.yourLine")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2.5 px-4 pb-4 pt-0">
            <p className="text-lg font-medium sm:text-xl">
              <JapaneseText
                text={currentPair.user.text}
                showFurigana={showFurigana}
                sourceSession="shadow"
              />
            </p>
            {currentPair.user.reading && currentPair.user.reading.trim() !== currentPair.user.text.trim() && (
              <div className="rounded-md bg-muted/25 px-3 py-2 text-sm leading-relaxed text-muted-foreground">
                <p>
                  {currentPair.user.reading}
                </p>
              </div>
            )}
            {showPitchAccent && sentencePitchTokens.length > 0 && (
              <SentencePitchStrip tokens={sentencePitchTokens} />
            )}
            {showTranslations && userTranslation && (
              <div className="rounded-md bg-muted/25 px-3 py-2 text-sm leading-relaxed text-muted-foreground">
                <p>
                  {userTranslation}
                </p>
              </div>
            )}
            {showTranslations && !userTranslation && userTranslationError && (
              <div className="flex items-center justify-between gap-2 rounded-md bg-muted/25 px-3 py-2 text-xs text-destructive">
                <span>{userTranslationError}</span>
                <button
                  type="button"
                  className="underline underline-offset-2 hover:opacity-80 disabled:opacity-50"
                  disabled={retryingTranslationKey === userTranslationKey}
                  onClick={() => void handleRetryTranslation(currentPairIndex * 2 + 1)}
                >
                  {t("common.retry")}
                </button>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Badge variant={phase === "transcribing" ? "accent" : phase === "waiting" ? "review" : "outline"}>
                {phase === "playing"
                  ? t("shadow.phasePlaying")
                  : phase === "waiting"
                    ? (userIsSpeaking ? t("shadow.phaseListening") : t("shadow.phaseReady"))
                    : phase === "transcribing"
                      ? t("shadow.phaseTranscribing")
                      : t("shadow.phaseReviewed")}
              </Badge>
              {isListening && (
                <Badge variant="secondary">
                  <Mic className="mr-1 size-3" />
                  {vadLoading ? t("shadow.voiceStarting") : t("shadow.voiceLive")}
                </Badge>
              )}
            </div>
            {phase === "result" && currentAttempt && currentReviewResult && (
              <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t("shadow.resultTitle")}
                  </span>
                  <div className="flex items-center gap-2">
                    <Badge variant={getReviewBadgeVariant(currentReviewResult)}>
                      {currentReviewResult === "pass"
                        ? t("shadow.resultPass")
                        : t("shadow.needsWorkBadge")}
                    </Badge>
                    {currentScorePercent !== null && (
                      <Badge variant="outline" className="tabular-nums">
                        {t("shadow.scoreLabel", { score: currentScorePercent })}
                      </Badge>
                    )}
                  </div>
                </div>
                {currentAttempt.transcript && (
                  <p className="text-sm leading-relaxed">
                    <span className="font-medium text-muted-foreground">
                      {t("shadow.youSaidLabel")}:
                    </span>{" "}
                    <JapaneseText
                      text={currentAttempt.transcript}
                      showFurigana={showFurigana}
                      sourceSession="shadow"
                    />
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {currentReviewResult === "pass" ? t("shadow.passHint") : t("shadow.failHint")}
                </p>
                <div className="pt-1">
                  {recordedAudioUrl ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleToggleUserRecordingPlayback}
                    >
                      {isPlayingUserRecording ? (
                        <Square className="mr-1 size-3.5 fill-current" />
                      ) : (
                        <Play className="mr-1 size-3.5" />
                      )}
                      {isPlayingUserRecording
                        ? t("shadow.playingYourRecording")
                        : t("shadow.replayYourRecording")}
                    </Button>
                  ) : (
                    <span className="text-xs text-muted-foreground">
                      {t("shadow.recordingPlaybackUnavailable")}
                    </span>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {voiceInputMode === "push-to-talk" && (phase === "waiting" || phase === "transcribing") && (
          <PushToTalkControl
            active={isPushToTalkActive}
            finalizing={isPushToTalkFinalizing}
            disabled={!isListening || phase !== "waiting"}
            onPressStart={handlePushToTalkStart}
            onPressEnd={handlePushToTalkEnd}
          />
        )}

        <div className="flex flex-wrap gap-2">
          {phase === "result" ? (
            <>
              <Button variant="outline" onClick={() => void handleRetryCurrentTurn()}>
                <RotateCcw className="mr-1 size-4" />
                {t("shadow.resultRetry")}
              </Button>
              <Button onClick={() => void moveToNextTurn()}>
                <SkipForward className="mr-1 size-4" />
                {currentPairIndex + 1 >= pairs.length
                  ? t("shadow.finishSession")
                  : t("shadow.nextTurn")}
              </Button>
            </>
          ) : (
            <Button variant="ghost" onClick={() => void handleManualAdvance()}>
              <SkipForward className="mr-1 size-4" />
              {t("shadow.advanceManually")}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function SummaryMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border bg-muted/20 p-4">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold">{value}</p>
    </div>
  );
}

type ShadowReviewResult = "pass" | "needs_work" | "skipped";

function getReviewResult(attempt: ShadowAttempt | undefined): ShadowReviewResult {
  if (!attempt) {
    return "needs_work";
  }

  if (attempt.manualAdvance || attempt.result === "skipped") {
    return "skipped";
  }

  return attempt.result === "close" ? "pass" : "needs_work";
}

function getReviewBadgeVariant(result: ShadowReviewResult): "success" | "destructive-soft" | "outline" {
  switch (result) {
    case "pass":
      return "success";
    case "skipped":
      return "outline";
    case "needs_work":
    default:
      return "destructive-soft";
  }
}
