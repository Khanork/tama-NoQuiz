import { useState, useEffect, useCallback, useMemo, useReducer, useRef } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { ShadowModeScreen } from "@/components/conversation/ShadowModeScreen";
import { PushToTalkControl } from "@/components/conversation/PushToTalkControl";
import { VoiceVisualizer } from "@/components/conversation/VoiceVisualizer";
import { TranscriptBubbles } from "@/components/conversation/TranscriptBubbles";
import { MessageBubble } from "@/components/conversation/MessageBubble";
import { SpeechRateControl } from "@/components/conversation/SpeechRateControl";
import { VoiceTranscriptReviewBar } from "@/components/conversation/VoiceTranscriptReviewBar";
import { ConversationHintsPanel } from "@/components/conversation/ConversationHintsPanel";
import { AudioWarningBanner } from "@/components/conversation/AudioWarningBanner";
import { BrailleLoader } from "@/components/ui/braille-loader";
import { shouldSubmitOnEnter } from "@/lib/ime";
import { buildWhisperInitialPrompt } from "@/lib/whisper-prompt";
import {
  INITIAL_CONVERSATION_HINT_PANEL_STATE,
  VOICE_HINT_PANEL_LIMIT,
  canOpenConversationHints,
  getConversationHintsForScenario,
  hasConversationHintContent,
  reduceConversationHintPanelState,
  shouldShowConversationHintsPanel,
} from "@/lib/conversation-hints";
import { localizeScenario } from "@/data/scenarios";
import {
  useVoiceTurnController,
  type VoiceTurnExecutionContext,
  type VoiceTurnMetadata,
} from "@/hooks/useVoiceTurnController";
import { useShowFurigana } from "@/hooks/useShowFurigana";
import { useI18n } from "@/i18n";
import {
  buildShadowPreviewSenseiViewContext,
  buildScenarioConversationSenseiViewContext,
  buildScenarioPreviewSenseiViewContext,
} from "@/services/sensei-context";
import { shadowScriptHasRequiredMetadata } from "@/services/shadow";
import {
  createStreamingSpeaker,
  getEnglishVoiceDisplayName,
  initializeTTS,
  stopCurrentAudio,
  getStoredEngineType,
  type StreamingSpeaker,
} from "@/services/tts";
import { getTranscriptionEngine } from "@/services/transcription";
import {
  cycleVoiceTranscriptReviewMode,
  getConversationAccentPractice,
  getVoiceInputMode,
  getVoiceTranscriptReviewMode,
  setVoiceTranscriptReviewMode,
  type VoiceTranscriptReviewMode,
} from "@/services/voice-input";
import {
  buildScenarioPrompt,
  generateShadowScript,
  isAbortError,
  resolveTaskTarget,
  shouldUseToolCalling,
  streamMessage,
  streamMessageWithTools,
  type PromptVocabHint,
} from "@/services/claude";
import { getDueVocabulary, getShadowScript, getUserProfile, saveShadowScript } from "@/services/storage";
import { trackVocabularyUsage } from "@/services/tools";
import type { Message, Scenario, ScenarioRunMode, SenseiViewContext, ShadowScript, UserProfile } from "@/types";
import { Loader2, ArrowUp, Mic, Keyboard, LogOut, RefreshCcw, Square, Lightbulb } from "lucide-react";

type InputMode = "voice" | "text";

interface VoiceModeScreenProps {
  scenario: Scenario;
  onEndSession?: (messages: Message[], scenario: Scenario) => void;
  onContextChange?: (context: SenseiViewContext) => void;
}

export function VoiceModeScreen({ scenario, onEndSession, onContextChange }: VoiceModeScreenProps) {
  const { locale, t } = useI18n();
  const [showFurigana, , toggleFurigana] = useShowFurigana();
  const localizedScenario = localizeScenario(scenario, locale);
  const [messages, setMessages] = useState<Message[]>([]);
  const [started, setStarted] = useState(false);
  const [runMode, setRunMode] = useState<ScenarioRunMode>("conversation");
  const [inputMode, setInputMode] = useState<InputMode>("voice");
  const [voiceInputMode] = useState(getVoiceInputMode);
  const [voiceTranscriptReviewMode, setReviewModeState] = useState<VoiceTranscriptReviewMode>(
    getVoiceTranscriptReviewMode
  );
  const [conversationAccentPractice, setConversationAccentPracticeState] = useState<boolean>(
    getConversationAccentPractice
  );
  const [ttsStatus, setTtsStatus] = useState<{
    available: boolean;
    speakerName: string;
    checked: boolean;
  }>({ available: false, speakerName: "", checked: false });
  const [error, setError] = useState<string | null>(null);
  const [showCaptions, setShowCaptions] = useState(false);
  const [hintPanelState, dispatchHintPanel] = useReducer(
    reduceConversationHintPanelState,
    INITIAL_CONVERSATION_HINT_PANEL_STATE
  );
  const [playingHintId, setPlayingHintId] = useState<string | null>(null);
  const playingHintIdRef = useRef<string | null>(null);

  const scenarioHints = useMemo(
    () => getConversationHintsForScenario(scenario.id, { limit: VOICE_HINT_PANEL_LIMIT }),
    [scenario.id]
  );
  const scenarioObjectives = useMemo(
    () => localizedScenario.objectives.filter((objective) => objective.trim().length > 0),
    [localizedScenario.objectives]
  );
  const hasHintContent = hasConversationHintContent(scenarioHints, scenarioObjectives);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [promptDueVocab, setPromptDueVocab] = useState<PromptVocabHint[]>([]);
  const [detailsExpanded, setDetailsExpanded] = useState(!scenario.isCustom);
  const [isLoading, setIsLoading] = useState(false);
  const [isShadowLoading, setIsShadowLoading] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [shadowScript, setShadowScript] = useState<ShadowScript | null>(null);
  const [draftMessage, setDraftMessage] = useState("");
  const [textComposerHeight, setTextComposerHeight] = useState(0);

  const messagesRef = useRef<Message[]>([]);
  const sessionEndedRef = useRef(false);
  const sessionDueVocabRef = useRef<PromptVocabHint[] | null>(null);
  const activeTextAbortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const textComposerRef = useRef<HTMLFormElement>(null);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => {
    getUserProfile().then(setUserProfile).catch(console.error);
    getDueVocabulary(6).then(setPromptDueVocab).catch(() => {});
  }, []);

  useEffect(() => {
    const syncReviewPrefs = () => {
      setReviewModeState(getVoiceTranscriptReviewMode());
      setConversationAccentPracticeState(getConversationAccentPractice());
    };
    window.addEventListener("tama-config-changed", syncReviewPrefs);
    return () => window.removeEventListener("tama-config-changed", syncReviewPrefs);
  }, []);

  useEffect(() => {
    getShadowScript(scenario.id)
      .then((loadedScript) => {
        setShadowScript(
          loadedScript && shadowScriptHasRequiredMetadata(loadedScript)
            ? loadedScript
            : null
        );
      })
      .catch((err) => {
        console.error("Failed to load shadow script:", err);
        setShadowScript(null);
      });
  }, [scenario.id]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;

    async function checkTTS() {
      try {
        const result = await initializeTTS();
        if (!disposed) {
          setTtsStatus({ available: result.available, speakerName: result.speakerName, checked: true });
        }
      } catch {
        if (!disposed) {
          setTtsStatus({ available: false, speakerName: "", checked: true });
        }
      }
    }

    void checkTTS();

    listen<boolean>("voicevox-status-changed", () => {
      if (!disposed) {
        void checkTTS();
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const generateAndPersistShadowScript = useCallback(
    async (forceRegenerate: boolean): Promise<ShadowScript> => {
      if (!forceRegenerate && shadowScript && shadowScriptHasRequiredMetadata(shadowScript)) {
        return shadowScript;
      }

      const profile = userProfile || (await getUserProfile());
      const generated = await generateShadowScript(
        scenario,
        profile.jlpt_level,
        profile.response_length,
        { name: profile.name, age: profile.age, aboutYou: profile.aboutYou }
      );

      const nextScript: ShadowScript = {
        id: crypto.randomUUID(),
        scenarioId: scenario.id,
        generatedAt: new Date().toISOString(),
        turns: generated.turns,
        focusPhrases: generated.focusPhrases,
      };

      await saveShadowScript(nextScript);
      setShadowScript(nextScript);
      return nextScript;
    },
    [scenario, shadowScript, userProfile]
  );

  const handleStartShadow = useCallback(
    async (forceRegenerate: boolean = false) => {
      setError(null);
      setIsShadowLoading(true);

      try {
        await generateAndPersistShadowScript(forceRegenerate);
        setRunMode("shadow");
        setStarted(true);
      } catch (err) {
        console.error("Error preparing shadow session:", err);
        setError(err instanceof Error ? err.message : t("shadow.generateFailed"));
      } finally {
        setIsShadowLoading(false);
      }
    },
    [generateAndPersistShadowScript, t]
  );

  useEffect(() => {
    if (inputMode === "text") {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isLoading, inputMode, textComposerHeight]);

  useEffect(() => {
    if (inputMode !== "text" || !textComposerRef.current) {
      return;
    }

    const composer = textComposerRef.current;
    const updateHeight = () => setTextComposerHeight(composer.getBoundingClientRect().height);
    updateHeight();

    const resizeObserver = new ResizeObserver(updateHeight);
    resizeObserver.observe(composer);

    return () => resizeObserver.disconnect();
  }, [inputMode]);

  const abortActiveTextTurn = useCallback(() => {
    if (activeTextAbortRef.current) {
      activeTextAbortRef.current.abort();
      activeTextAbortRef.current = null;
    }
  }, []);

  // --- Shared streaming send logic ---
  const sendAndRespond = useCallback(
    async (
      text: string,
      streamOpts?: {
        signal?: AbortSignal;
        onSentence?: (sentence: string) => void;
        onAssistantMessageId?: (id: string) => void;
        voiceMeta?: VoiceTurnMetadata;
      }
    ): Promise<{ response: string; assistantMessage: Message } | undefined> => {
      if (!text.trim()) return undefined;

      dispatchHintPanel({ type: "turn-submitted" });
      playingHintIdRef.current = null;
      setPlayingHintId(null);
      setError(null);
      setIsLoading(true);

      const userMessage: Message = {
        id: crypto.randomUUID(),
        role: "user",
        content: text.trim(),
        timestamp: new Date().toISOString(),
        ...(streamOpts?.voiceMeta?.asrConfidence
          ? { asrConfidence: streamOpts.voiceMeta.asrConfidence }
          : {}),
        ...(streamOpts?.voiceMeta?.rawAsrTranscript
          ? { rawAsrTranscript: streamOpts.voiceMeta.rawAsrTranscript }
          : {}),
      };
      const allMessages = [...messagesRef.current, userMessage];
      setMessages(allMessages);
      void trackVocabularyUsage(userMessage.content, { source: "user" }).catch((err) => {
        console.error("Failed to track learner vocabulary usage:", err);
      });

      const assistantId = crypto.randomUUID();
      const assistantTimestamp = new Date().toISOString();
      streamOpts?.onAssistantMessageId?.(assistantId);

      try {
        const includeFlashcardVocab = userProfile?.include_flashcard_vocab_in_conversations ?? true;
        const useToolCalling = shouldUseToolCalling(resolveTaskTarget("chat").provider);
        let dueVocab: PromptVocabHint[] | undefined;
        if (includeFlashcardVocab && !useToolCalling) {
          if (sessionDueVocabRef.current === null) {
            try {
              sessionDueVocabRef.current = await getDueVocabulary(2);
            } catch {
              sessionDueVocabRef.current = [];
            }
          }
          dueVocab = sessionDueVocabRef.current;
        }
        const systemPrompt = buildScenarioPrompt(
          scenario,
          userProfile?.jlpt_level || "N5",
          userProfile?.auto_adjust_level || false,
          "Continue the conversation in character.",
          userProfile?.response_length || "natural",
          { name: userProfile?.name, age: userProfile?.age, aboutYou: userProfile?.aboutYou },
          includeFlashcardVocab,
          { useToolCalling, dueVocab }
        );

        const handleDelta = (_delta: string, accumulated: string) => {
          if (sessionEndedRef.current || streamOpts?.signal?.aborted) return;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === assistantId);
            if (exists) {
              return prev.map((m) =>
                m.id === assistantId ? { ...m, content: accumulated } : m
              );
            }
            return [
              ...prev,
              {
                id: assistantId,
                role: "assistant",
                content: accumulated,
                timestamp: assistantTimestamp,
              },
            ];
          });
        };

        const response = includeFlashcardVocab
          ? await streamMessageWithTools(allMessages, systemPrompt, {
              signal: streamOpts?.signal,
              onDelta: handleDelta,
              onSentence: streamOpts?.onSentence,
            })
          : await streamMessage(allMessages, systemPrompt, {
              signal: streamOpts?.signal,
              onDelta: handleDelta,
              onSentence: streamOpts?.onSentence,
            });

        if (sessionEndedRef.current || streamOpts?.signal?.aborted) return undefined;

        const assistantMessage: Message = {
          id: assistantId,
          role: "assistant",
          content: response,
          timestamp: assistantTimestamp,
        };
        setMessages((prev) => {
          const exists = prev.some((m) => m.id === assistantId);
          return exists
            ? prev.map((m) => (m.id === assistantId ? assistantMessage : m))
            : [...prev, assistantMessage];
        });

        return { response, assistantMessage };
      } catch (err) {
        if (sessionEndedRef.current || streamOpts?.signal?.aborted || isAbortError(err)) {
          return undefined;
        }
        const errMsg = err instanceof Error ? err.message : "Failed to process";
        const friendlyMsg = errMsg.includes("No text content")
          ? t("scenario.aiNoText")
          : errMsg;
        setError(friendlyMsg);
        setTimeout(() => setError(null), 5000);
        return undefined;
      } finally {
        setIsLoading(false);
      }
    },
    [scenario, t, userProfile]
  );

  const handleVoiceSubmitTurn = useCallback(
    async (transcript: string, ctx: VoiceTurnExecutionContext, meta?: VoiceTurnMetadata) => {
      if (sessionEndedRef.current) return undefined;
      const result = await sendAndRespond(transcript, {
        signal: ctx.signal,
        onSentence: ctx.speakSentence,
        voiceMeta: meta,
      });
      if (sessionEndedRef.current || ctx.signal.aborted) return undefined;
      return result?.response;
    },
    [sendAndRespond]
  );

  // --- Text submit handler (streams text + speaks sentence-by-sentence when TTS is online) ---
  const handleTextSubmit = useCallback(
    async (text: string) => {
      abortActiveTextTurn();
      const controller = new AbortController();
      activeTextAbortRef.current = controller;

      let assistantId: string | null = null;
      let speaker: StreamingSpeaker | null = null;
      let completedNormally = false;

      try {
        await sendAndRespond(text, {
          signal: controller.signal,
          onAssistantMessageId: (id) => {
            assistantId = id;
          },
          onSentence: ttsStatus.available
            ? (sentence) => {
                if (controller.signal.aborted || sessionEndedRef.current) return;
                if (!speaker) {
                  speaker = createStreamingSpeaker({
                    signal: controller.signal,
                    onFirstAudioStart: () => {
                      if (!controller.signal.aborted && assistantId) {
                        setSpeakingMessageId(assistantId);
                      }
                    },
                  });
                }
                speaker.enqueue(sentence);
              }
            : undefined,
        });

        const activeSpeaker = speaker as StreamingSpeaker | null;
        if (activeSpeaker && !controller.signal.aborted && !sessionEndedRef.current) {
          try {
            await activeSpeaker.finish();
          } catch (err) {
            if (!controller.signal.aborted) {
              console.error("TTS error:", err);
            }
          }
        }
        completedNormally = true;
      } finally {
        const activeSpeaker = speaker as StreamingSpeaker | null;
        if (activeSpeaker && (!completedNormally || controller.signal.aborted || sessionEndedRef.current)) {
          activeSpeaker.abort();
        }
        if (activeTextAbortRef.current === controller) {
          activeTextAbortRef.current = null;
        }
        setSpeakingMessageId(null);
      }
    },
    [abortActiveTextTurn, sendAndRespond, ttsStatus.available]
  );

  const whisperInitialPrompt = useMemo(
    () =>
      buildWhisperInitialPrompt({
        userName: userProfile?.name,
        scenarioTitleJa: scenario.title_ja,
        dueVocab: promptDueVocab,
        focusPhrases: shadowScript?.focusPhrases,
      }),
    [promptDueVocab, scenario.title_ja, shadowScript?.focusPhrases, userProfile?.name]
  );

  const {
    conversationState,
    amplitude,
    isListening,
    isUserSpeaking: userIsSpeaking,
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
    runStreamedVoiceTurn,
    replayMessageAudio,
    pendingReview,
    confirmReview,
    reRecordReview,
    cancelReview,
    audioWarning,
    dismissAudioWarning,
    isReconnectingMic,
    reconnectMic,
  } = useVoiceTurnController({
    active: inputMode === "voice" && started && runMode === "conversation",
    voiceInputMode,
    voiceTranscriptReviewMode,
    conversationAccentPractice,
    ttsAvailable: ttsStatus.available,
    initialPrompt: whisperInitialPrompt,
    onSubmitTurn: handleVoiceSubmitTurn,
    onError: setError,
  });

  useEffect(() => {
    setDetailsExpanded(!scenario.isCustom);
    setRunMode("conversation");
    setStarted(false);
    setMessages([]);
    setInputMode("voice");
    setError(null);
    setShowCaptions(false);
    setSpeakingMessageId(null);
    setShadowScript(null);
    setDraftMessage("");
    dispatchHintPanel({ type: "screen-reset" });
    playingHintIdRef.current = null;
    setPlayingHintId(null);
    sessionEndedRef.current = false;
    abortActiveTextTurn();
    void stopVoice();
  }, [abortActiveTextTurn, scenario.id, scenario.isCustom, stopVoice]);

  useEffect(() => {
    dispatchHintPanel({
      type: "conversation-state-changed",
      nextState: conversationState,
    });
    if (conversationState !== "speaking" && playingHintIdRef.current !== null) {
      playingHintIdRef.current = null;
      setPlayingHintId(null);
    }
  }, [conversationState]);

  useEffect(() => {
    if (userIsSpeaking && playingHintIdRef.current !== null) {
      playingHintIdRef.current = null;
      setPlayingHintId(null);
      stopCurrentAudio();
    }
  }, [userIsSpeaking]);

  const handleStopHintSample = useCallback(() => {
    playingHintIdRef.current = null;
    setPlayingHintId(null);
    if (!interruptAI()) {
      stopCurrentAudio();
    }
  }, [interruptAI]);

  const handlePlayHintSample = useCallback(
    (phraseId: string, ja: string) => {
      if (!ttsStatus.available || !ja.trim()) return;
      playingHintIdRef.current = phraseId;
      setPlayingHintId(phraseId);
      void replayMessageAudio(ja, { useVoiceTuning: false }).finally(() => {
        if (playingHintIdRef.current === phraseId) {
          playingHintIdRef.current = null;
          setPlayingHintId(null);
        }
      });
    },
    [replayMessageAudio, ttsStatus.available]
  );

  const handleCloseHints = useCallback(() => {
    if (playingHintIdRef.current !== null) {
      handleStopHintSample();
    }
    dispatchHintPanel({ type: "close" });
  }, [handleStopHintSample]);

  useEffect(() => {
    return () => {
      sessionEndedRef.current = true;
      abortActiveTextTurn();
      stopCurrentAudio();
    };
  }, [abortActiveTextTurn]);

  useEffect(() => {
    if (!started) {
      if (runMode === "shadow") {
        onContextChange?.(
          buildShadowPreviewSenseiViewContext({
            scenario,
            locale,
            level: userProfile?.jlpt_level,
            ttsStatus: !ttsStatus.checked ? "checking" : ttsStatus.available ? "available" : "unavailable",
            shadowScript,
          })
        );
      } else {
        onContextChange?.(
          buildScenarioPreviewSenseiViewContext({
            scenario,
            locale,
            level: userProfile?.jlpt_level,
            vocabReviewEnabled: userProfile?.include_flashcard_vocab_in_conversations,
            ttsStatus: !ttsStatus.checked ? "checking" : ttsStatus.available ? "available" : "unavailable",
          })
        );
      }
      return;
    }

    if (runMode === "shadow") {
      return;
    }

    onContextChange?.(
      buildScenarioConversationSenseiViewContext({
        scenario,
        locale,
        inputMode,
        conversationState: conversationState === "reviewing" ? "transcribing" : conversationState,
        started,
        messages,
      })
    );
  }, [conversationState, inputMode, locale, messages, onContextChange, runMode, scenario, shadowScript, started, ttsStatus.available, ttsStatus.checked, userProfile]);

  // --- Start session (uses voice when TTS is available, falls back to text mode otherwise) ---
  const handleStartConversation = useCallback(
    async (requestedMode?: InputMode) => {
      const startMode: InputMode =
        requestedMode ?? (ttsStatus.available ? "voice" : "text");
      setRunMode("conversation");
      setInputMode(startMode);
      setStarted(true);
      setError(null);
      sessionEndedRef.current = false;

      if (startMode === "text") {
        setIsLoading(true);
      }

      try {
        const includeFlashcardVocab = userProfile?.include_flashcard_vocab_in_conversations ?? true;
        const token =
          startMode === "voice"
            ? await startVoice({
                startPaused: true,
                initialState: "thinking",
                requireWhisperLoaded: getTranscriptionEngine() === "local",
              })
            : undefined;

        const useToolCalling = shouldUseToolCalling(resolveTaskTarget("chat").provider);
        let dueVocab: PromptVocabHint[] | undefined;
        if (includeFlashcardVocab && !useToolCalling) {
          try {
            sessionDueVocabRef.current = await getDueVocabulary(2);
          } catch {
            sessionDueVocabRef.current = [];
          }
          dueVocab = sessionDueVocabRef.current;
        }
        const systemPrompt = buildScenarioPrompt(
          scenario,
          userProfile?.jlpt_level || "N5",
          userProfile?.auto_adjust_level || false,
          "Start the conversation with a natural greeting in Japanese. Keep it simple and welcoming.",
          userProfile?.response_length || "natural",
          { name: userProfile?.name, age: userProfile?.age, aboutYou: userProfile?.aboutYou },
          includeFlashcardVocab,
          { useToolCalling, dueVocab }
        );

        const greetingId = crypto.randomUUID();
        const greetingTimestamp = new Date().toISOString();
        const upsertGreeting = (content: string) => {
          if (sessionEndedRef.current) return;
          setMessages([
            {
              id: greetingId,
              role: "assistant",
              content,
              timestamp: greetingTimestamp,
            },
          ]);
        };

        if (startMode === "voice" && token !== undefined) {
          const stillValid = await runStreamedVoiceTurn(token, async (ctx) => {
            const response = includeFlashcardVocab
              ? await streamMessageWithTools([], systemPrompt, {
                  signal: ctx.signal,
                  onDelta: (_delta, accumulated) => upsertGreeting(accumulated),
                  onSentence: ctx.speakSentence,
                })
              : await streamMessage([], systemPrompt, {
                  signal: ctx.signal,
                  onDelta: (_delta, accumulated) => upsertGreeting(accumulated),
                  onSentence: ctx.speakSentence,
                });
            if (!ctx.signal.aborted && !sessionEndedRef.current) {
              upsertGreeting(response);
            }
            return response;
          });
          if (!stillValid || sessionEndedRef.current) return;
          resumeListening(token);
        } else {
          abortActiveTextTurn();
          const controller = new AbortController();
          activeTextAbortRef.current = controller;
          let speaker: StreamingSpeaker | null = null;
          let completedNormally = false;
          try {
            const onSentence = ttsStatus.available
              ? (sentence: string) => {
                  if (controller.signal.aborted || sessionEndedRef.current) return;
                  if (!speaker) {
                    speaker = createStreamingSpeaker({
                      signal: controller.signal,
                      onFirstAudioStart: () => {
                        if (!controller.signal.aborted) {
                          setSpeakingMessageId(greetingId);
                        }
                      },
                    });
                  }
                  speaker.enqueue(sentence);
                }
              : undefined;

            const response = includeFlashcardVocab
              ? await streamMessageWithTools([], systemPrompt, {
                  signal: controller.signal,
                  onDelta: (_delta, accumulated) => upsertGreeting(accumulated),
                  onSentence,
                })
              : await streamMessage([], systemPrompt, {
                  signal: controller.signal,
                  onDelta: (_delta, accumulated) => upsertGreeting(accumulated),
                  onSentence,
                });

            if (sessionEndedRef.current || controller.signal.aborted) return;
            upsertGreeting(response);

            const activeSpeaker = speaker as StreamingSpeaker | null;
            if (activeSpeaker) {
              try {
                await activeSpeaker.finish();
              } catch (err) {
                if (!controller.signal.aborted) console.error("TTS error:", err);
              }
            }
            completedNormally = true;
          } finally {
            const activeSpeaker = speaker as StreamingSpeaker | null;
            if (activeSpeaker && (!completedNormally || controller.signal.aborted || sessionEndedRef.current)) {
              activeSpeaker.abort();
            }
            if (activeTextAbortRef.current === controller) {
              activeTextAbortRef.current = null;
            }
            setSpeakingMessageId(null);
          }
        }
      } catch (err) {
        if (sessionEndedRef.current || isAbortError(err)) return;
        console.error("Error starting session:", err);
        if (startMode === "voice") {
          await stopVoice();
        }
        setError(err instanceof Error ? err.message : t("scenario.failedToStart"));
        setStarted(false);
      } finally {
        if (startMode === "text") {
          setIsLoading(false);
        }
      }
    },
    [
      abortActiveTextTurn,
      resumeListening,
      runStreamedVoiceTurn,
      scenario,
      startVoice,
      stopVoice,
      t,
      ttsStatus.available,
      userProfile,
    ]
  );

  // --- Mode switching ---
  const handleSwitchToText = useCallback(() => {
    dispatchHintPanel({ type: "screen-reset" });
    playingHintIdRef.current = null;
    setPlayingHintId(null);
    abortActiveTextTurn();
    pauseVoice();
    setInputMode("text");
  }, [abortActiveTextTurn, pauseVoice]);

  const handleSwitchToVoice = useCallback(async () => {
    abortActiveTextTurn();
    stopCurrentAudio();
    setError(null);
    setInputMode("voice");
    try {
      await startVoice({
        startPaused: false,
        initialState: "listening",
        requireWhisperLoaded: getTranscriptionEngine() === "local",
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("scenario.failedToStart"));
      setInputMode("text");
    }
  }, [abortActiveTextTurn, startVoice, t]);

  // --- End session ---
  const endSession = useCallback(() => {
    sessionEndedRef.current = true;
    dispatchHintPanel({ type: "screen-reset" });
    playingHintIdRef.current = null;
    setPlayingHintId(null);
    abortActiveTextTurn();
    stopCurrentAudio();
    void stopVoice();
    if (onEndSession) {
      onEndSession(messages, scenario);
    }
  }, [abortActiveTextTurn, messages, scenario, onEndSession, stopVoice]);

  // ── Setup screen ──
  if (!started) {
    return (
      <div className="h-full overflow-y-auto p-4">
        <div className="mx-auto flex min-h-full w-full max-w-lg items-start justify-center py-4">
          <Card className="w-full">
            <CardHeader>
              <CardTitle className="text-center">
                {scenario.title_ja}
                <span className="block text-sm font-normal text-muted-foreground mt-1">
                  {localizedScenario.title}
                </span>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="text-muted-foreground">{localizedScenario.description}</p>

              <div className="text-sm">
                <p><strong>{t("scenario.settingLabel")}</strong> {localizedScenario.setting}</p>
              </div>

              {scenario.isCustom && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  onClick={() => setDetailsExpanded((prev) => !prev)}
                >
                  {detailsExpanded ? t("scenario.hideDetails") : t("scenario.showDetails")}
                </Button>
              )}

              {detailsExpanded && (
                <div className="text-sm space-y-2">
                  <p><strong>{t("scenario.partnerLabel")}</strong> {localizedScenario.character_role}</p>
                  <div>
                    <strong>{t("scenario.objectivesLabel")}</strong>
                    <ul className="list-disc list-inside mt-1">
                      {localizedScenario.objectives.map((obj, i) => (
                        <li key={i}>{obj}</li>
                      ))}
                    </ul>
                  </div>
                  {scenario.custom_prompt && (
                    <div>
                      <strong>{t("scenario.structureLabel")}</strong>
                      <p className="mt-1 text-muted-foreground whitespace-pre-line text-xs bg-muted/50 rounded p-2">
                        {scenario.custom_prompt}
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap gap-2 text-xs">
                {userProfile && (
                  <>
                    <Badge
                      variant="accent"
                    >
                      {t("scenario.levelLabel", { level: userProfile.jlpt_level })}
                    </Badge>
                    {userProfile.include_flashcard_vocab_in_conversations && (
                      <Badge variant="review">
                        {t("scenario.vocabReviewOn")}
                      </Badge>
                    )}
                  </>
                )}
                {ttsStatus.checked && (
                  <Badge variant={ttsStatus.available ? "success" : "destructive-soft"}>
                    {ttsStatus.available
                      ? t("scenario.ttsVoice", { voice: getEnglishVoiceDisplayName(ttsStatus.speakerName) })
                      : t("scenario.ttsOffline", { engine: getStoredEngineType() === "voicevox" ? "VOICEVOX" : "SBV2" })}
                  </Badge>
                )}
              </div>

              {(vadError || error) && (
                <Alert variant="destructive">
                  <AlertDescription>{vadError || error}</AlertDescription>
                </Alert>
              )}

              <div className="flex overflow-hidden rounded-lg border">
                <button
                  type="button"
                  className={`flex-1 py-2 text-sm font-medium transition-colors ${
                    runMode === "conversation"
                      ? "bg-primary text-primary-foreground"
                      : "hover:bg-muted"
                  }`}
                  onClick={() => setRunMode("conversation")}
                >
                  {t("common.conversation")}
                </button>
                <button
                  type="button"
                  className={`flex-1 border-l py-2 text-sm font-medium transition-colors ${
                    runMode === "shadow"
                      ? "bg-primary text-primary-foreground"
                      : "hover:bg-muted"
                  }`}
                  onClick={() => setRunMode("shadow")}
                >
                  {t("shadow.modeLabel")}
                </button>
              </div>

              {runMode === "conversation" ? (
                <Button
                  onClick={() => void handleStartConversation()}
                  className="w-full"
                  size="lg"
                  disabled={vadLoading || isLoading}
                >
                  {ttsStatus.checked && !ttsStatus.available
                    ? `${t("scenario.startSession")} (${t("scenario.textMode")})`
                    : t("scenario.startSession")}
                </Button>
              ) : (
                <div className="space-y-3 rounded-xl border bg-muted/20 p-4">
                  <div className="space-y-1">
                    <p className="text-sm font-medium">{t("shadow.previewTitle")}</p>
                    <p className="text-sm text-muted-foreground">{t("shadow.previewDescription")}</p>
                  </div>

                  {shadowScript && (
                    <div className="rounded-lg border bg-background px-3 py-2 text-sm">
                      <p className="font-medium">{t("shadow.cachedScriptReady")}</p>
                      <p className="mt-1 text-muted-foreground">
                        {t("shadow.cachedScriptMeta", {
                          turns: Math.max(1, Math.floor(shadowScript.turns.length / 2)),
                        })}
                      </p>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <Button
                      onClick={() => void handleStartShadow(false)}
                      disabled={isShadowLoading}
                    >
                      {isShadowLoading
                        ? <Loader2 className="mr-1 size-4 animate-spin" />
                        : shadowScript
                          ? <RefreshCcw className="mr-1 size-4" />
                          : null}
                      {shadowScript ? t("shadow.replayScript") : t("shadow.startSession")}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void handleStartShadow(true)}
                      disabled={isShadowLoading}
                    >
                      {isShadowLoading ? <Loader2 className="mr-1 size-4 animate-spin" /> : <RefreshCcw className="mr-1 size-4" />}
                      {shadowScript ? t("shadow.regenerateScript") : t("shadow.generateScript")}
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    );
  }

  if (runMode === "shadow" && shadowScript) {
    return (
      <ShadowModeScreen
        scenario={scenario}
        script={shadowScript}
        onRegenerateScript={() => generateAndPersistShadowScript(true)}
        onBackToPreview={() => {
          stopCurrentAudio();
          setStarted(false);
          setError(null);
          setRunMode("shadow");
        }}
        onContextChange={onContextChange}
      />
    );
  }

  // ── Voice mode ──
  if (inputMode === "voice") {
    const hasTranscript = showCaptions && messages.length > 0;
    const reviewQuickModeLabel =
      voiceTranscriptReviewMode === "always"
        ? t("voiceReview.quickModeAlways")
        : voiceTranscriptReviewMode === "off"
          ? t("voiceReview.quickModeOff")
          : t("voiceReview.quickModeLowConfidence");

    return (
      <div className="flex h-full flex-col max-w-3xl mx-auto overflow-hidden">
        {audioWarning && (
          <AudioWarningBanner
            kind={audioWarning}
            onDismiss={dismissAudioWarning}
            reconnecting={isReconnectingMic}
            onReconnect={() => {
              setError(null);
              void reconnectMic();
            }}
          />
        )}
        {error && (
          <Alert variant="destructive" className="mx-4 mt-2 mb-0">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="relative flex-1 min-h-0 overflow-hidden">
          <div
            className={`pointer-events-none absolute inset-x-0 z-0 flex justify-center transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              hasTranscript ? "top-0" : "top-1/2 -translate-y-1/2"
            }`}
          >
            <div
              className={`transition-transform duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                hasTranscript ? "-translate-y-[58%] scale-[1.78]" : "translate-y-0 scale-100"
              }`}
            >
              <VoiceVisualizer
                amplitude={amplitude}
                isSpeaking={conversationState === "speaking"}
                isListening={
                  conversationState === "listening" &&
                  isListening &&
                  (voiceInputMode === "automatic" || isPushToTalkActive)
                }
                isUserSpeaking={userIsSpeaking}
                isProcessing={conversationState === "transcribing" || conversationState === "thinking"}
                size={hasTranscript ? 168 : 120}
                blur={hasTranscript ? 16 : 3}
              />
            </div>
          </div>

          <div
            className={`relative z-10 flex h-full min-h-0 flex-col px-4 transition-all duration-700 ease-[cubic-bezier(0.22,1,0.36,1)] ${
              hasTranscript ? "pt-3 opacity-100" : "pt-10 opacity-0 pointer-events-none"
            }`}
          >
            <div className="flex-1 min-h-0">
              <TranscriptBubbles
                messages={messages}
                visibleCount={4}
                onReplayAudio={replayMessageAudio}
              />
            </div>
          </div>
        </div>

        {conversationState === "reviewing" && pendingReview && (
          <VoiceTranscriptReviewBar
            rawTranscript={pendingReview.rawTranscript}
            confidence={pendingReview.confidence}
            showAccentPractice={conversationAccentPractice}
            ttsAvailable={ttsStatus.available}
            onConfirm={confirmReview}
            onReRecord={reRecordReview}
            onCancel={cancelReview}
          />
        )}

        {shouldShowConversationHintsPanel({
          isOpen: hintPanelState.isOpen,
          conversationState,
          hasContent: hasHintContent,
        }) && (
          <ConversationHintsPanel
            objectives={scenarioObjectives}
            hints={scenarioHints}
            expandedHintId={hintPanelState.expandedHintId}
            showFurigana={showFurigana}
            ttsAvailable={ttsStatus.available}
            playingHintId={playingHintId}
            onTogglePhrase={(phraseId) =>
              dispatchHintPanel({ type: "toggle-phrase", phraseId })
            }
            onPlaySample={handlePlayHintSample}
            onStopSample={handleStopHintSample}
            onClose={handleCloseHints}
          />
        )}

        {voiceInputMode === "push-to-talk" && (
          <PushToTalkControl
            active={isPushToTalkActive}
            finalizing={isPushToTalkFinalizing}
            disabled={pushToTalkDisabled}
            onPressStart={() => void beginPushToTalk()}
            onPressEnd={() => void endPushToTalk()}
          />
        )}

        <div className="flex flex-shrink-0 flex-wrap justify-center gap-3 px-4 py-3">
          {canInterrupt && (
            <Button variant="destructive" size="sm" onClick={() => interruptAI()}>
              <Square className="size-3.5 mr-1.5 fill-current" />
              {t("scenario.stopAI")}
            </Button>
          )}
          <SpeechRateControl />
          {hasHintContent && (
            <Button
              variant={hintPanelState.isOpen ? "secondary" : "ghost"}
              size="sm"
              disabled={!canOpenConversationHints(conversationState)}
              onClick={() => {
                if (hintPanelState.isOpen) {
                  handleCloseHints();
                } else {
                  dispatchHintPanel({
                    type: "toggle",
                    conversationState,
                    hasContent: hasHintContent,
                  });
                }
              }}
            >
              <Lightbulb className="size-3.5 mr-1" />
              {t("voiceHints.buttonLabel")}
            </Button>
          )}
          <Button
            variant={voiceTranscriptReviewMode === "off" ? "ghost" : "secondary"}
            size="sm"
            onClick={() => {
              const next = cycleVoiceTranscriptReviewMode(voiceTranscriptReviewMode);
              setVoiceTranscriptReviewMode(next);
              setReviewModeState(next);
            }}
            title={t("voiceReview.settingDescription")}
          >
            {t("voiceReview.quickToggleLabel", { mode: reviewQuickModeLabel })}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setShowCaptions(!showCaptions)}>
            {showCaptions ? t("scenario.hideTranscript") : t("scenario.showTranscript")}
          </Button>
          {showCaptions && (
            <Button
              variant={showFurigana ? "secondary" : "ghost"}
              size="sm"
              onClick={toggleFurigana}
              title={showFurigana ? t("furigana.hide") : t("furigana.show")}
            >
              ふりがな
            </Button>
          )}
          <Button variant="ghost" size="sm" onClick={handleSwitchToText}>
            <Keyboard className="size-4 mr-1" />
            {t("scenario.textMode")}
          </Button>
          <Button variant="outline" size="sm" onClick={endSession}>
            {t("scenario.endConversation")}
          </Button>
        </div>
      </div>
    );
  }

  // ── Text mode ──
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1">
        <div className="relative flex min-h-0 flex-1 flex-col">
          {error && (
            <Alert variant="destructive" className="mx-4 mt-4 shrink-0">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <ScrollArea className="min-h-0 flex-1" hideScrollbar>
            <div
              className="space-y-4 px-4 pt-4"
              style={{ paddingBottom: textComposerHeight > 0 ? textComposerHeight + 28 : 144 }}
            >
              {messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  message={message}
                  isSpeaking={message.id === speakingMessageId}
                  layout="sensei-like"
                />
              ))}

              {isLoading && (
                <div className="flex justify-start">
                  <div className="flex items-center gap-2 rounded-xl border bg-card px-3 py-2 text-sm text-muted-foreground">
                    <BrailleLoader className="text-[13px]" />
                  </div>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          </ScrollArea>

          <form
            ref={textComposerRef}
            onSubmit={(e) => {
              e.preventDefault();
              const value = draftMessage.trim();
              if (value) {
                void handleTextSubmit(value);
                setDraftMessage("");
              }
            }}
            className="absolute inset-x-3 bottom-3 z-20"
          >
            <div className="rounded-2xl border border-border/80 bg-background/95 px-3 pt-2.5 pb-2 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/85">
              <Textarea
                name="textInput"
                placeholder={t("scenario.typeInJapanese")}
                disabled={isLoading}
                value={draftMessage}
                onChange={(event) => setDraftMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (shouldSubmitOnEnter(event)) {
                    event.preventDefault();
                    const value = draftMessage.trim();
                    if (value && !isLoading) {
                      void handleTextSubmit(value);
                      setDraftMessage("");
                    }
                  }
                }}
                className="min-h-[56px] resize-none border-0 bg-transparent px-0 py-0 text-sm shadow-none focus-visible:ring-0 dark:bg-transparent"
              />
              <div className="mt-1.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={handleSwitchToVoice}
                    title={t("scenario.switchToVoice")}
                    className="size-8 rounded-full"
                  >
                    <Mic className="size-4" />
                  </Button>
                  <Button
                    type="button"
                    variant={showFurigana ? "secondary" : "outline"}
                    size="sm"
                    onClick={toggleFurigana}
                    title={showFurigana ? t("furigana.hide") : t("furigana.show")}
                    className="h-8 rounded-full px-2.5 text-xs"
                  >
                    ふりがな
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    onClick={endSession}
                    title={t("scenario.endSession")}
                    className="size-8 rounded-full"
                  >
                    <LogOut className="size-4" />
                  </Button>
                </div>
                <Button
                  type="submit"
                  disabled={isLoading || !draftMessage.trim()}
                  size="icon"
                  title={t("scenario.send")}
                  className="size-9 shrink-0 rounded-full"
                >
                  <ArrowUp className="size-4" />
                </Button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
