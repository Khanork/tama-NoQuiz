import type { ReactNode } from "react";
import { Info, Mic } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { JapaneseText } from "@/components/japanese/JapaneseText";
import { FeedbackLanguageControl } from "@/components/settings/FeedbackLanguageControl";
import { useShowFurigana } from "@/hooks/useShowFurigana";
import { useI18n } from "@/i18n";
import type { FeedbackLanguage, SessionFeedback } from "@/types";

const RATING_CONFIG = {
  needs_work: { key: "history.needsWork", variant: "destructive" as const, icon: "📝" },
  good: { key: "history.good", variant: "default" as const, icon: "👍" },
  excellent: { key: "history.excellent", variant: "secondary" as const, icon: "🌟" },
} as const;

export interface FeedbackContentProps {
  feedback: SessionFeedback;
  variant?: "cards" | "compact";
  summaryTitle?: string;
  summarySubtitle?: ReactNode;
  showRatingBadge?: boolean;
  isWordAdded?: (vocab: SessionFeedback["vocabulary"][number], index: number) => boolean;
  onAddToSRS?: (vocabIndex: number) => void | Promise<void>;
  onAddAllToSRS?: () => void | Promise<void>;
  allWordsAdded?: boolean;
  showLanguageControl?: boolean;
  onFeedbackLanguageChange?: (language: FeedbackLanguage) => void;
  sourceSession?: string;
}

export function FeedbackContent({
  feedback,
  variant = "cards",
  summaryTitle,
  summarySubtitle,
  showRatingBadge = true,
  isWordAdded,
  onAddToSRS,
  onAddAllToSRS,
  allWordsAdded = false,
  showLanguageControl = false,
  onFeedbackLanguageChange,
  sourceSession = "feedback",
}: FeedbackContentProps) {
  const { t } = useI18n();
  const [showFurigana, , toggleFurigana] = useShowFurigana();

  const rating = RATING_CONFIG[feedback.summary.performance_rating];
  const hasTopics = feedback.summary.topics_covered.length > 0;
  const hasNextHint = Boolean(feedback.summary.next_session_hint);
  const hasGrammar = feedback.grammar_points.length > 0;
  const hasVocab = feedback.vocabulary.length > 0;
  const hasFluency = feedback.fluency_notes.length > 0;

  const topicsList = hasTopics ? (
    <ul className="flex flex-wrap gap-2 list-none p-0 m-0">
      {feedback.summary.topics_covered.map((topic, i) => (
        <li key={`${topic}-${i}`} className="inline-flex items-center">
          <Badge variant="secondary" className="text-xs">
            {topic}
          </Badge>
          {i < feedback.summary.topics_covered.length - 1 && (
            <span className="sr-only">, </span>
          )}
        </li>
      ))}
    </ul>
  ) : null;

  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground min-w-0">
        <Info className="size-3.5 shrink-0" />
        <span>{t("feedback.aiDisclaimer")}</span>
      </p>
      <div className="flex items-center gap-2 shrink-0">
        {showLanguageControl && (
          <FeedbackLanguageControl compact onChange={onFeedbackLanguageChange} />
        )}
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
    </div>
  );

  if (variant === "compact") {
    return (
      <div className="space-y-5">
        {toolbar}

        {hasTopics && (
          <div>
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">
              {t("feedback.topicsCovered")}
            </p>
            {topicsList}
          </div>
        )}

        {hasNextHint && (
          <div>
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-1">
              {t("feedback.nextTime")}
            </p>
            <p className="text-sm">
              <JapaneseText
                text={feedback.summary.next_session_hint}
                showFurigana={showFurigana}
                sourceSession={sourceSession}
              />
            </p>
          </div>
        )}

        {hasGrammar && (
          <div>
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">
              {t("feedback.grammarPoints")}
            </p>
            <div className="space-y-3">
              {feedback.grammar_points.map((point, i) => (
                <div key={i} className="rounded-lg bg-muted/50 p-3 space-y-1.5">
                  <div className="flex items-start gap-2">
                    <span className="text-destructive text-sm mt-0.5 shrink-0">✗</span>
                    <p className="text-sm">
                      <JapaneseText
                        text={point.issue}
                        showFurigana={showFurigana}
                        sourceSession={sourceSession}
                      />
                    </p>
                  </div>
                  <div className="flex items-start gap-2">
                    <span className="text-success text-sm mt-0.5 shrink-0">✓</span>
                    <p className="text-sm font-medium">
                      <JapaneseText
                        text={point.correction}
                        showFurigana={showFurigana}
                        sourceSession={sourceSession}
                      />
                    </p>
                  </div>
                  <p className="text-xs text-muted-foreground pl-5">
                    <JapaneseText
                      text={point.explanation}
                      showFurigana={showFurigana}
                      sourceSession={sourceSession}
                    />
                  </p>
                  {point.possible_asr_error === true && (
                    <div className="pl-5 pt-0.5">
                      <Badge
                        variant="outline"
                        className="text-[11px] font-normal text-muted-foreground gap-1"
                      >
                        <Mic className="size-3 shrink-0" />
                        {t("feedback.possibleAsrError")}
                      </Badge>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {hasVocab && (
          <>
            {hasGrammar && <Separator />}
            <div>
              <div className="flex items-center justify-between gap-3 mb-2">
                <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                  {t("feedback.vocabulary")} ({feedback.vocabulary.length})
                </p>
                {onAddAllToSRS && feedback.vocabulary.length > 1 && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void onAddAllToSRS()}
                    disabled={allWordsAdded}
                    className="h-7 text-xs shrink-0"
                  >
                    {allWordsAdded ? t("feedback.allAdded") : t("feedback.addAllToSrs")}
                  </Button>
                )}
              </div>
              <div className="space-y-2">
                {feedback.vocabulary.map((vocab, i) => {
                  const added = isWordAdded ? isWordAdded(vocab, i) : false;
                  return (
                    <div key={i} className="rounded-lg bg-muted/50 p-3">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline gap-2 flex-wrap">
                            <span className="text-base font-medium">
                              <JapaneseText
                                text={vocab.word}
                                showFurigana={showFurigana}
                                sourceSession={sourceSession}
                              />
                            </span>
                            {vocab.reading && vocab.reading !== vocab.word && (
                              <span className="text-sm text-muted-foreground">
                                {vocab.reading}
                              </span>
                            )}
                            <span className="text-sm">— {vocab.meaning}</span>
                          </div>
                          {vocab.example && (
                            <p className="text-xs text-muted-foreground mt-1 italic">
                              <JapaneseText
                                text={vocab.example}
                                showFurigana={showFurigana}
                                sourceSession={sourceSession}
                              />
                            </p>
                          )}
                        </div>
                        {onAddToSRS && (
                          <Button
                            variant={added ? "ghost" : "outline"}
                            size="sm"
                            className="shrink-0"
                            onClick={() => void onAddToSRS(i)}
                            disabled={added}
                          >
                            {added ? t("feedback.added") : t("feedback.addToSrs")}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </>
        )}

        {hasFluency && (
          <>
            {(hasGrammar || hasVocab) && <Separator />}
            <div>
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide mb-2">
                {t("feedback.fluencyNotes")}
              </p>
              <ul className="space-y-1.5">
                {feedback.fluency_notes.map((note, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm">
                    <span className="text-muted-foreground mt-0.5 shrink-0">•</span>
                    <span>
                      <JapaneseText
                        text={note}
                        showFurigana={showFurigana}
                        sourceSession={sourceSession}
                      />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </>
        )}

        {!hasGrammar && !hasVocab && !hasFluency && (
          <p className="text-sm text-muted-foreground text-center py-2">
            {t("common.none")}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {toolbar}

      {/* Summary Card */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-lg">
              {summaryTitle ?? t("feedback.summaryTitle")}
            </CardTitle>
            {showRatingBadge && (
              <Badge variant={rating.variant} className="text-xs px-2.5 py-0.5 shrink-0">
                {rating.icon} {t(rating.key)}
              </Badge>
            )}
          </div>
          {summarySubtitle && (
            <p className="text-sm text-muted-foreground">{summarySubtitle}</p>
          )}
        </CardHeader>
        <CardContent className="space-y-3">
          {hasTopics && (
            <div>
              <p className="text-sm font-medium mb-1.5">{t("feedback.topicsCovered")}</p>
              {topicsList}
            </div>
          )}
          {hasNextHint && (
            <div>
              <p className="text-sm font-medium mb-1">{t("feedback.nextTime")}</p>
              <p className="text-sm text-muted-foreground">
                <JapaneseText
                  text={feedback.summary.next_session_hint}
                  showFurigana={showFurigana}
                  sourceSession={sourceSession}
                />
              </p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Grammar Points */}
      {hasGrammar && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">{t("feedback.grammarPoints")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {feedback.grammar_points.map((point, i) => (
              <div key={i}>
                {i > 0 && <Separator className="mb-4" />}
                <div className="space-y-1.5">
                  <div className="flex items-start gap-2">
                    <span className="text-destructive line-through text-sm mt-0.5 shrink-0">✗</span>
                    <p className="text-sm">
                      <JapaneseText
                        text={point.issue}
                        showFurigana={showFurigana}
                        sourceSession={sourceSession}
                      />
                    </p>
                  </div>
                  <div className="flex items-start gap-2">
                    <span className="text-success text-sm mt-0.5 shrink-0">✓</span>
                    <p className="text-sm font-medium">
                      <JapaneseText
                        text={point.correction}
                        showFurigana={showFurigana}
                        sourceSession={sourceSession}
                      />
                    </p>
                  </div>
                  <p className="text-xs text-muted-foreground pl-5">
                    <JapaneseText
                      text={point.explanation}
                      showFurigana={showFurigana}
                      sourceSession={sourceSession}
                    />
                  </p>
                  {point.possible_asr_error === true && (
                    <div className="pl-5 pt-0.5">
                      <Badge
                        variant="outline"
                        className="text-[11px] font-normal text-muted-foreground gap-1"
                      >
                        <Mic className="size-3 shrink-0" />
                        {t("feedback.possibleAsrError")}
                      </Badge>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {/* Vocabulary */}
      {hasVocab && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-lg">{t("feedback.vocabulary")}</CardTitle>
              {onAddAllToSRS && feedback.vocabulary.length > 1 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void onAddAllToSRS()}
                  disabled={allWordsAdded}
                >
                  {allWordsAdded ? t("feedback.allAdded") : t("feedback.addAllToSrs")}
                </Button>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {feedback.vocabulary.map((vocab, i) => {
              const added = isWordAdded ? isWordAdded(vocab, i) : false;
              return (
                <div
                  key={i}
                  className="flex items-start justify-between gap-3 p-3 rounded-lg bg-muted/50"
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="text-lg font-medium">
                        <JapaneseText
                          text={vocab.word}
                          showFurigana={showFurigana}
                          sourceSession={sourceSession}
                        />
                      </span>
                      {vocab.reading && vocab.reading !== vocab.word && (
                        <span className="text-sm text-muted-foreground">
                          {vocab.reading}
                        </span>
                      )}
                    </div>
                    <p className="text-sm">{vocab.meaning}</p>
                    {vocab.example && (
                      <p className="text-xs text-muted-foreground italic">
                        <JapaneseText
                          text={vocab.example}
                          showFurigana={showFurigana}
                          sourceSession={sourceSession}
                        />
                      </p>
                    )}
                  </div>
                  {onAddToSRS && (
                    <Button
                      variant={added ? "ghost" : "outline"}
                      size="sm"
                      className="shrink-0"
                      onClick={() => void onAddToSRS(i)}
                      disabled={added}
                    >
                      {added ? t("feedback.added") : t("feedback.addToSrs")}
                    </Button>
                  )}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {/* Fluency Notes */}
      {hasFluency && (
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-lg">{t("feedback.fluencyNotes")}</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {feedback.fluency_notes.map((note, i) => (
                <li key={i} className="flex items-start gap-2 text-sm">
                  <span className="text-muted-foreground mt-0.5 shrink-0">•</span>
                  <span>
                    <JapaneseText
                      text={note}
                      showFurigana={showFurigana}
                      sourceSession={sourceSession}
                    />
                  </span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
