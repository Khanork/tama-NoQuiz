import { ChevronDown, ChevronRight, Lightbulb, Square, Volume2, X } from "lucide-react";
import { JapaneseText } from "@/components/japanese/JapaneseText";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { ConversationHint } from "@/lib/conversation-hints";

interface ConversationHintsPanelProps {
  objectives: readonly string[];
  hints: readonly ConversationHint[];
  expandedHintId: string | null;
  showFurigana: boolean;
  ttsAvailable: boolean;
  playingHintId: string | null;
  onTogglePhrase: (phraseId: string) => void;
  onPlaySample: (phraseId: string, ja: string) => void;
  onStopSample: () => void;
  onClose: () => void;
}

export function ConversationHintsPanel({
  objectives,
  hints,
  expandedHintId,
  showFurigana,
  ttsAvailable,
  playingHintId,
  onTogglePhrase,
  onPlaySample,
  onStopSample,
  onClose,
}: ConversationHintsPanelProps) {
  const { locale, t } = useI18n();

  return (
    <div className="mx-4 mb-2 rounded-2xl border border-border/80 bg-background/95 p-3 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/90">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
          <Lightbulb className="size-3.5 text-muted-foreground" />
          <span>{t("voiceHints.panelTitle")}</span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          onClick={onClose}
          title={t("voiceHints.close")}
          aria-label={t("voiceHints.close")}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="max-h-60 space-y-3 overflow-y-auto pr-1">
        {objectives.length > 0 && (
          <div className="space-y-1">
            <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("voiceHints.objectivesHeading")}
            </p>
            <ul className="list-disc list-inside space-y-0.5 text-xs text-muted-foreground">
              {objectives.map((objective, idx) => (
                <li key={idx}>{objective}</li>
              ))}
            </ul>
          </div>
        )}

        {hints.length > 0 && (
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
                {t("voiceHints.phrasesHeading")}
              </p>
              <span className="text-[11px] text-muted-foreground">
                {t("voiceHints.tapToReveal")}
              </span>
            </div>

            <div className="space-y-1">
              {hints.map((hint) => {
                const isExpanded = expandedHintId === hint.id;
                const isPlaying = playingHintId === hint.id;
                const gloss = locale === "es" ? hint.gloss.es : hint.gloss.en;

                return (
                  <div
                    key={hint.id}
                    className="rounded-lg border border-border/60 bg-muted/25"
                  >
                    <button
                      type="button"
                      className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-muted/50 rounded-lg transition-colors"
                      onClick={() => onTogglePhrase(hint.id)}
                      aria-expanded={isExpanded}
                    >
                      <span>{hint.situation}</span>
                      {isExpanded ? (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                      )}
                    </button>

                    {isExpanded && (
                      <div className="border-t border-border/50 px-2.5 py-2 space-y-1.5">
                        <div className="text-sm text-foreground">
                          <JapaneseText
                            text={hint.ja}
                            showFurigana={showFurigana}
                            sourceSession="conversation"
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-xs text-muted-foreground">{gloss}</p>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="h-7 px-2 text-xs"
                            disabled={!ttsAvailable && !isPlaying}
                            title={!ttsAvailable ? t("voiceHints.ttsUnavailable") : undefined}
                            onClick={() => {
                              if (isPlaying) {
                                onStopSample();
                              } else {
                                onPlaySample(hint.id, hint.ja);
                              }
                            }}
                          >
                            {isPlaying ? (
                              <>
                                <Square className="mr-1 size-3 fill-current" />
                                {t("voiceHints.stopSample")}
                              </>
                            ) : (
                              <>
                                <Volume2 className="mr-1 size-3" />
                                {t("voiceHints.playSample")}
                              </>
                            )}
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
