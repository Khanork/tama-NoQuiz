import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import { MessageBubble } from "@/components/conversation/MessageBubble";
import { VoiceVisualizer } from "@/components/conversation/VoiceVisualizer";
import { TranscriptBubbles } from "@/components/conversation/TranscriptBubbles";
import { PushToTalkControl } from "@/components/conversation/PushToTalkControl";
import { SpeechRateControl } from "@/components/conversation/SpeechRateControl";
import { VoiceTranscriptReviewBar } from "@/components/conversation/VoiceTranscriptReviewBar";
import { AudioWarningBanner } from "@/components/conversation/AudioWarningBanner";
import {
  useVoiceTurnController,
  type VoiceTurnExecutionContext,
  type VoiceTurnMetadata,
} from "@/hooks/useVoiceTurnController";
import { useShowFurigana } from "@/hooks/useShowFurigana";
import { useI18n } from "@/i18n";
import { shouldSubmitOnEnter } from "@/lib/ime";
import { buildWhisperInitialPrompt } from "@/lib/whisper-prompt";
import { getPendingOngoingChatMessages } from "@/lib/ongoing-chat-pending";
import { buildOngoingChatSenseiViewContext } from "@/services/sensei-context";
import {
  isAbortError,
  streamMessage,
  buildOngoingChatPrompt,
  getContextMessages,
  summarizeConversation,
  ONGOING_CHAT_SUMMARIZE_THRESHOLD,
  ONGOING_CHAT_KEEP_AFTER_SUMMARIZE,
} from "@/services/claude";
import {
  createStreamingSpeaker,
  initializeTTS,
  stopCurrentAudio,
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
import { getOngoingChat, saveOngoingChat, getUserProfile } from "@/services/storage";
import { trackVocabularyUsage } from "@/services/tools";
import type { Message, OngoingChat, SenseiViewContext, UserProfile } from "@/types";
import { ArrowUp, Loader2, ClipboardCheck, LogOut, Mic, Keyboard, Square } from "lucide-react";
import { OngoingFeedbackDialog } from "@/components/ongoing/OngoingFeedbackDialog";

type InputMode = "text" | "voice";

interface OngoingChatScreenProps {
  chatId: string;
  onBack: () => void;
  onContextChange?: (context: SenseiViewContext) => void;
}

export function OngoingChatScreen({ chatId, onBack, onContextChange }: OngoingChatScreenProps) {
  const { t } = useI18n();
  const [showFurigana, , toggleFurigana] = useShowFurigana();
  const [chat, setChat] = useState<OngoingChat | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ttsAvailable, setTtsAvailable] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [inputMode, setInputMode] = useState<InputMode>("text");
  const [voiceInputMode] = useState(getVoiceInputMode);
  const [voiceTranscriptReviewMode, setReviewModeState] = useState<VoiceTranscriptReviewMode>(
    getVoiceTranscriptReviewMode
  );
  const [conversationAccentPractice, setConversationAccentPracticeState] = useState<boolean>(
    getConversationAccentPractice
  );
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [draftMessage, setDraftMessage] = useState("");

  // Voice mode state
  const [showCaptions, setShowCaptions] = useState(true);

  const bottomRef = useRef<HTMLDivElement>(null);
  const messagesRef = useRef<Message[]>([]);
  const sessionEndedRef = useRef(false);
  const activeTextAbortRef = useRef<AbortController | null>(null);

  const abortActiveTextTurn = useCallback(() => {
    if (activeTextAbortRef.current) {
      activeTextAbortRef.current.abort();
      activeTextAbortRef.current = null;
    }
  }, []);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => {
    return () => {
      sessionEndedRef.current = true;
      abortActiveTextTurn();
      stopCurrentAudio();
    };
  }, [abortActiveTextTurn]);

  useEffect(() => {
    initializeTTS().then((r) => setTtsAvailable(r.available)).catch(() => {});
    getUserProfile().then(setUserProfile);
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
    let cancelled = false;
    getOngoingChat(chatId).then((loaded) => {
      if (!cancelled && loaded) {
        setChat(loaded);
        setMessages(loaded.messages);
      }
    });
    return () => { cancelled = true; };
  }, [chatId]);

  useEffect(() => {
    if (inputMode === "text") {
      bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, [messages, isLoading, inputMode]);

  useEffect(() => {
    if (!chat) return;
    onContextChange?.(
      buildOngoingChatSenseiViewContext({
        chatId: chat.id,
        name: chat.name,
        persona: chat.persona,
        summary: chat.summary,
        inputMode,
        messages,
      })
    );
  }, [chat, inputMode, messages, onContextChange]);

  const persistMessages = useCallback(
    async (updatedMessages: Message[]) => {
      if (!chat) return;
      const updated: OngoingChat = {
        ...chat,
        messages: updatedMessages,
        lastActiveAt: new Date().toISOString(),
        totalMessages: chat.totalMessages + 1,
      };
      setChat(updated);
      await saveOngoingChat(updated);
    },
    [chat]
  );

  const sendAndRespond = useCallback(
    async (
      text: string,
      streamOpts?: {
        signal?: AbortSignal;
        onSentence?: (sentence: string) => void;
        onAssistantMessageId?: (id: string) => void;
        voiceMeta?: VoiceTurnMetadata;
      }
    ) => {
      if (!text.trim() || !chat) return;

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
      const withUser = [...messagesRef.current, userMessage];
      setMessages(withUser);
      void trackVocabularyUsage(userMessage.content, { source: "user" }).catch((err) => {
        console.error("Failed to track learner vocabulary usage:", err);
      });

      const assistantId = crypto.randomUUID();
      const assistantTimestamp = new Date().toISOString();
      streamOpts?.onAssistantMessageId?.(assistantId);

      try {
        const profile = userProfile || (await getUserProfile());
        const systemPrompt = buildOngoingChatPrompt(
          chat,
          profile.jlpt_level,
          profile.auto_adjust_level,
          profile.response_length,
          { name: profile.name, age: profile.age, aboutYou: profile.aboutYou }
        );

        const contextMessages = getContextMessages(withUser);
        const response = await streamMessage(contextMessages, systemPrompt, {
          signal: streamOpts?.signal,
          onSentence: streamOpts?.onSentence,
          onDelta: (_delta, accumulated) => {
            if (sessionEndedRef.current || streamOpts?.signal?.aborted) return;
            setMessages([
              ...withUser,
              {
                id: assistantId,
                role: "assistant",
                content: accumulated,
                timestamp: assistantTimestamp,
              },
            ]);
          },
        });

        if (sessionEndedRef.current || streamOpts?.signal?.aborted) return;

        const assistantMessage: Message = {
          id: assistantId,
          role: "assistant",
          content: response,
          timestamp: assistantTimestamp,
        };

        const withAssistant = [...withUser, assistantMessage];
        setMessages(withAssistant);
        void trackVocabularyUsage(response, { source: "assistant" }).catch((err) => {
          console.error("Failed to track assistant vocabulary usage:", err);
        });

        const updated: OngoingChat = {
          ...chat,
          messages: withAssistant,
          lastActiveAt: new Date().toISOString(),
          totalMessages: chat.totalMessages + 2,
        };
        setChat(updated);
        await saveOngoingChat(updated);

        return { assistantMessage, response };
      } catch (err) {
        if (sessionEndedRef.current || streamOpts?.signal?.aborted || isAbortError(err)) {
          return undefined;
        }
        console.error("Error sending message:", err);
        setError(err instanceof Error ? err.message : "Failed to send message");
        await persistMessages(withUser);
        return undefined;
      } finally {
        setIsLoading(false);
      }
    },
    [chat, persistMessages, userProfile]
  );

  // --- Text mode handler ---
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
          onSentence: ttsAvailable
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
    [abortActiveTextTurn, sendAndRespond, ttsAvailable]
  );

  // --- Voice mode handler ---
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

  const whisperInitialPrompt = useMemo(
    () =>
      buildWhisperInitialPrompt({
        userName: userProfile?.name,
        personaName: chat?.name,
      }),
    [chat?.name, userProfile?.name]
  );

  const {
    conversationState: voiceConvState,
    amplitude,
    isListening,
    isUserSpeaking: userIsSpeaking,
    isPushToTalkActive,
    isPushToTalkFinalizing,
    pushToTalkDisabled,
    canInterrupt,
    interruptAI,
    beginPushToTalk,
    endPushToTalk,
    startVoice,
    stopVoice,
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
    active: inputMode === "voice",
    voiceInputMode,
    voiceTranscriptReviewMode,
    conversationAccentPractice,
    ttsAvailable,
    initialPrompt: whisperInitialPrompt,
    onSubmitTurn: handleVoiceSubmitTurn,
    onError: setError,
  });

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

  const handleSwitchToText = useCallback(() => {
    abortActiveTextTurn();
    void stopVoice();
    setInputMode("text");
  }, [abortActiveTextTurn, stopVoice]);

  const handleEndSession = useCallback(async () => {
    if (!chat) { onBack(); return; }

    sessionEndedRef.current = true;
    abortActiveTextTurn();
    stopCurrentAudio();
    await stopVoice();

    if (messagesRef.current.length > ONGOING_CHAT_SUMMARIZE_THRESHOLD) {
      setIsSummarizing(true);
      try {
        const messagesToSummarize = messagesRef.current.slice(
          0, messagesRef.current.length - ONGOING_CHAT_KEEP_AFTER_SUMMARIZE
        );
        const keptMessages = messagesRef.current.slice(-ONGOING_CHAT_KEEP_AFTER_SUMMARIZE);
        const newSummary = await summarizeConversation(chat.summary, messagesToSummarize);
        await saveOngoingChat({
          ...chat, messages: keptMessages, summary: newSummary,
          lastActiveAt: new Date().toISOString(),
        });
      } catch (err) {
        console.error("Summarization failed:", err);
        await saveOngoingChat({
          ...chat, messages: messagesRef.current,
          lastActiveAt: new Date().toISOString(),
        });
      } finally {
        setIsSummarizing(false);
      }
    } else {
      await saveOngoingChat({
        ...chat, messages: messagesRef.current,
        lastActiveAt: new Date().toISOString(),
      });
    }
    onBack();
  }, [abortActiveTextTurn, chat, onBack, stopVoice]);

  const feedbackMessages = chat ? getPendingOngoingChatMessages(chat) : [];
  const hasFeedbackMessages = feedbackMessages.length > 0 && feedbackMessages.some(m => m.role === "user");

  const handleFeedbackGenerated = useCallback(async () => {
    if (!chat) return;
    const updated: OngoingChat = { ...chat, lastFeedbackAtTotal: chat.totalMessages };
    setChat(updated);
    await saveOngoingChat(updated);
  }, [chat]);

  if (!chat) {
    return (
      <div className="flex items-center justify-center h-full">
        <p className="text-muted-foreground">Chat not found</p>
      </div>
    );
  }

  if (isSummarizing) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3">
        <Loader2 className="size-8 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Summarizing conversation history...</p>
      </div>
    );
  }

  // ── Voice mode layout ──
  if (inputMode === "voice") {
    const hasTranscript = showCaptions && messages.length > 0;
    const reviewQuickModeLabel =
      voiceTranscriptReviewMode === "always"
        ? t("voiceReview.quickModeAlways")
        : voiceTranscriptReviewMode === "off"
          ? t("voiceReview.quickModeOff")
          : t("voiceReview.quickModeLowConfidence");

    return (
      <div className="flex flex-col h-screen max-w-3xl mx-auto overflow-hidden">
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
                isSpeaking={voiceConvState === "speaking"}
                isListening={
                  voiceConvState === "listening" &&
                  isListening &&
                  (voiceInputMode === "automatic" || isPushToTalkActive)
                }
                isUserSpeaking={userIsSpeaking}
                isProcessing={voiceConvState === "transcribing" || voiceConvState === "thinking"}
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

        {voiceConvState === "reviewing" && pendingReview && (
          <VoiceTranscriptReviewBar
            rawTranscript={pendingReview.rawTranscript}
            confidence={pendingReview.confidence}
            showAccentPractice={conversationAccentPractice}
            ttsAvailable={ttsAvailable}
            onConfirm={confirmReview}
            onReRecord={reRecordReview}
            onCancel={cancelReview}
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
          <Button variant="outline" size="sm" onClick={handleEndSession}>
            {t("scenario.endSession")}
          </Button>
        </div>
      </div>
    );
  }

  // ── Text mode layout ──
  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1">
        <div className="relative flex min-h-0 flex-1 flex-col">
      {error && (
        <Alert variant="destructive" className="mx-4 mt-4">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-4 px-4 pt-4 pb-36">
          {chat.summary && messages.length === 0 && (
            <div className="text-center py-4">
              <p className="text-sm text-muted-foreground italic">
                Previous conversation history loaded
              </p>
            </div>
          )}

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
                <p>...</p>
              </div>
            </div>
          )}

          {messages.length === 0 && !isLoading && (
            <div className="text-center py-8 text-muted-foreground">
              <p className="text-sm">
                {chat.totalMessages > 0
                  ? `Say something to continue your conversation with ${chat.name}`
                  : `Start chatting with ${chat.name}!`}
              </p>
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </ScrollArea>

      <form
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
            placeholder={`Message ${chat.name}...`}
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
                title="Switch to voice"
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
                onClick={() => setFeedbackOpen(true)}
                disabled={!hasFeedbackMessages || isLoading}
                title={hasFeedbackMessages ? "Get feedback on recent messages" : "No new messages to review"}
                className="size-8 rounded-full"
              >
                <ClipboardCheck className="size-4" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                onClick={handleEndSession}
                title="End session"
                className="size-8 rounded-full"
              >
                <LogOut className="size-4" />
              </Button>
            </div>
            <Button
              type="submit"
              disabled={isLoading || !draftMessage.trim()}
              size="icon"
              title="Send"
              className="size-9 shrink-0 rounded-full"
            >
              <ArrowUp className="size-4" />
            </Button>
          </div>
        </div>
      </form>

      <OngoingFeedbackDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        chatId={chat.id}
        messages={feedbackMessages}
        chatName={chat.name}
        chatPersona={chat.persona}
        onFeedbackGenerated={handleFeedbackGenerated}
      />
        </div>
      </div>
    </div>
  );
}
