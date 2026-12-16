import { useState, useEffect, useCallback, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import { ScrollArea } from "@/components/ui/scroll-area";
import { FeedbackContent } from "@/components/feedback/FeedbackContent";
import { useI18n } from "@/i18n";
import { generateFeedback } from "@/services/claude";
import { parseFeedbackResponse } from "@/services/feedback-parser";
import { generateDailyStudyPlan } from "@/services/study-plan";
import { formatLocalDate } from "@/services/local-date";
import {
  addVocabItem,
  getUserProfile,
  getVocabulary,
  insertSessionIfMissing,
  saveSession,
  updateUserProfile,
} from "@/services/storage";
import type { Message, Scenario, SessionFeedback, Session } from "@/types";

interface FeedbackScreenProps {
  messages: Message[];
  scenario: Scenario;
  onStartNewSession: () => void;
  onGoHome: () => void;
}

export function FeedbackScreen({
  messages,
  scenario,
  onStartNewSession,
  onGoHome,
}: FeedbackScreenProps) {
  const { locale, t } = useI18n();
  const [feedback, setFeedback] = useState<SessionFeedback | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [addedWords, setAddedWords] = useState<Set<string>>(new Set());
  const [sessionSaved, setSessionSaved] = useState(false);
  const mountedRef = useRef(true);
  const sessionRef = useRef<Session | null>(null);
  const sessionSavePromiseRef = useRef<Promise<void> | null>(null);
  const feedbackRequestRef = useRef<Promise<void> | null>(null);

  if (!sessionRef.current) {
    const firstMsg = messages[0];
    const lastMsg = messages[messages.length - 1];
    const startTime = new Date(firstMsg?.timestamp || Date.now());
    const endTime = new Date(lastMsg?.timestamp || Date.now());
    const durationSeconds = Math.max(
      0,
      Math.round((endTime.getTime() - startTime.getTime()) / 1000)
    );

    sessionRef.current = {
      id: firstMsg?.id ? `session:${firstMsg.id}` : crypto.randomUUID(),
      date: new Date().toISOString(),
      scenario,
      messages,
      feedback: null,
      duration_seconds: durationSeconds,
      run_mode: "conversation",
    };
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureSessionSaved = useCallback(async () => {
    if (!sessionSavePromiseRef.current) {
      sessionSavePromiseRef.current = (async () => {
        const session = sessionRef.current;
        if (!session) return;

        const inserted = await insertSessionIfMissing(session);
        if (mountedRef.current) {
          setSessionSaved(true);
          setSaveError(null);
        }

        if (inserted) {
          try {
            const profile = await getUserProfile();
            await updateUserProfile({
              total_sessions: profile.total_sessions + 1,
            });
          } catch (profileError) {
            console.error("Failed to update session count:", profileError);
          }
        }
      })().catch((saveFailure) => {
        sessionSavePromiseRef.current = null;
        throw saveFailure;
      });
    }

    return sessionSavePromiseRef.current;
  }, []);

  const saveFeedbackData = useCallback(async (fb: SessionFeedback) => {
    await ensureSessionSaved();
    const session = sessionRef.current;
    if (!session) return;

    await saveSession({ ...session, feedback: fb });

    try {
      const profile = await getUserProfile();
      const newTopics = fb.summary.topics_covered.filter(
        (topic) => !profile.topics_covered.includes(topic)
      );
      const newStruggles = fb.grammar_points
        .slice(0, 3)
        .map((point) => point.explanation);

      await updateUserProfile({
        topics_covered: [...profile.topics_covered, ...newTopics].slice(-20),
        recent_struggles:
          newStruggles.length > 0 ? newStruggles : profile.recent_struggles,
      });
    } catch (profileError) {
      console.error("Failed to update profile from session feedback:", profileError);
    }

    void generateDailyStudyPlan().catch((planError) => {
      console.error("Failed to refresh daily study plan after session:", planError);
    });
  }, [ensureSessionSaved]);

  const runFeedback = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    try {
      await ensureSessionSaved();
    } catch (saveFailure) {
      console.error("Failed to save completed session:", saveFailure);
      if (mountedRef.current) {
        setSaveError(t("feedback.saveFailed"));
      }
    }

    try {
      const raw = await generateFeedback(messages, {
        title: scenario.title,
        description: scenario.description,
      }, locale);
      if (!mountedRef.current) return;

      const parsed = parseFeedbackResponse(raw);
      await saveFeedbackData(parsed);
      if (!mountedRef.current) return;
      setFeedback(parsed);
    } catch (feedbackFailure) {
      console.error("Feedback generation failed:", feedbackFailure);
      if (mountedRef.current) {
        setError(t("feedback.generateFailed"));
      }
    } finally {
      if (mountedRef.current) setIsLoading(false);
    }
  }, [ensureSessionSaved, locale, messages, saveFeedbackData, scenario.description, scenario.title, t]);

  const requestFeedback = useCallback(() => {
    if (!feedbackRequestRef.current) {
      feedbackRequestRef.current = runFeedback().finally(() => {
        feedbackRequestRef.current = null;
      });
    }
    return feedbackRequestRef.current;
  }, [runFeedback]);

  useEffect(() => {
    if (messages.length > 0) {
      void requestFeedback();
    } else {
      setIsLoading(false);
      setError(t("feedback.noConversation"));
    }
  }, [messages.length, requestFeedback, t]);

  const handleAddToSRS = useCallback(
    async (vocabIndex: number) => {
      if (!feedback) return;
      const vocab = feedback.vocabulary[vocabIndex];
      if (!vocab) return;

      const existing = await getVocabulary();
      const alreadyExists = existing.some(
        (v) => v.word === vocab.word && v.meaning === vocab.meaning
      );
      if (alreadyExists) {
        setAddedWords((prev) => new Set(prev).add(vocab.word));
        return;
      }

      await addVocabItem({
        word: vocab.word,
        reading: vocab.reading,
        meaning: vocab.meaning,
        example: vocab.example,
        source_session: vocab.source_session || formatLocalDate(),
      });

      setAddedWords((prev) => new Set(prev).add(vocab.word));
    },
    [feedback]
  );

  const handleAddAllToSRS = useCallback(async () => {
    if (!feedback) return;
    for (let i = 0; i < feedback.vocabulary.length; i++) {
      if (!addedWords.has(feedback.vocabulary[i].word)) {
        await handleAddToSRS(i);
      }
    }
  }, [feedback, addedWords, handleAddToSRS]);

  if (isLoading) {
    return <FeedbackSkeleton messageCount={messages.length} scenarioTitle={scenario.title} />;
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-full p-4">
        <Card className="w-full max-w-lg">
          <CardContent className="py-8 space-y-4 text-center">
            <h2 className="text-xl font-semibold">{t("feedback.sessionComplete")}</h2>
            <p className="text-muted-foreground">
              {t("feedback.messagesInScenario", { count: messages.length, title: scenario.title })}
            </p>
            <Alert variant="destructive">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
            {sessionSaved && (
              <Alert>
                <AlertDescription>{t("feedback.sessionSavedWithoutFeedback")}</AlertDescription>
              </Alert>
            )}
            {saveError && (
              <Alert variant="destructive">
                <AlertDescription>{saveError}</AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap gap-2 justify-center pt-2">
              <Button variant="outline" onClick={onGoHome}>
                {t("common.home")}
              </Button>
              <Button variant="outline" onClick={() => void requestFeedback()}>
                {t("feedback.retry")}
              </Button>
              <Button onClick={onStartNewSession}>{t("feedback.newSession")}</Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (!feedback) return null;

  const userMsgCount = messages.filter((m) => m.role === "user").length;

  return (
    <ScrollArea className="h-full">
      <div className="max-w-3xl mx-auto p-4 pb-12 space-y-6">
        {saveError && (
          <Alert variant="destructive">
            <AlertDescription>{saveError}</AlertDescription>
          </Alert>
        )}

        <FeedbackContent
          feedback={feedback}
          variant="cards"
          summaryTitle={t("feedback.sessionFeedback")}
          summarySubtitle={`${scenario.title_ja} — ${t("feedback.exchanges", { count: userMsgCount })}`}
          isWordAdded={(vocab) => addedWords.has(vocab.word)}
          onAddToSRS={handleAddToSRS}
          onAddAllToSRS={handleAddAllToSRS}
          allWordsAdded={feedback.vocabulary.every((v) => addedWords.has(v.word))}
          showLanguageControl
          onFeedbackLanguageChange={() => void requestFeedback()}
          sourceSession="feedback"
        />

        {/* Actions */}
        <div className="flex gap-3 justify-center pt-2">
          <Button variant="outline" onClick={onGoHome}>
            {t("common.home")}
          </Button>
          <Button onClick={onStartNewSession}>{t("feedback.startNewSession")}</Button>
        </div>
      </div>
    </ScrollArea>
  );
}

function FeedbackSkeleton({
  messageCount,
  scenarioTitle,
}: {
  messageCount: number;
  scenarioTitle: string;
}) {
  const { t } = useI18n();
  return (
    <div className="max-w-3xl mx-auto p-4 pb-12 space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div className="space-y-2">
              <Skeleton className="h-6 w-40" />
              <Skeleton className="h-4 w-56" />
            </div>
            <Skeleton className="h-7 w-24 rounded-full" />
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <Skeleton className="h-5 w-32" />
        </CardHeader>
        <CardContent className="space-y-4">
          {[1, 2].map((i) => (
            <div key={i} className="space-y-2">
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-3 w-2/3" />
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-3">
          <Skeleton className="h-5 w-28" />
        </CardHeader>
        <CardContent className="space-y-3">
          {[1, 2, 3].map((i) => (
            <div key={i} className="flex justify-between items-center p-3 rounded-lg bg-muted/50">
              <div className="space-y-1.5 flex-1">
                <Skeleton className="h-5 w-24" />
                <Skeleton className="h-4 w-40" />
              </div>
              <Skeleton className="h-8 w-16 rounded-md" />
            </div>
          ))}
        </CardContent>
      </Card>

      <div className="text-center">
        <p className="text-sm text-muted-foreground animate-pulse">
          {t("feedback.analyzing", { count: messageCount, title: scenarioTitle })}
        </p>
      </div>
    </div>
  );
}
