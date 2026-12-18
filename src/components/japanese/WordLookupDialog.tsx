import { useCallback, useEffect, useState } from "react";
import { BookOpen, Check, Languages, Plus, RotateCcw, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { BrailleLoader } from "@/components/ui/braille-loader";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { PitchAccentDiagram } from "@/components/japanese/PitchAccentDiagram";
import { useI18n } from "@/i18n";
import { isImeComposing } from "@/lib/ime";
import {
  DICTIONARY_AI_DISCLAIMER_VI,
  MAX_DICTIONARY_TRANSLATION_SENSES,
  getCachedVietnameseGlosses,
  translateDictionaryEntryToVietnamese,
  type DictionaryGlossTranslationResult,
} from "@/services/dictionary-translation";
import {
  isBareKanaQuery,
  lookupJapaneseDictionary,
  type DictionaryEntry,
} from "@/services/japanese";
import { addVocabItem, getVocabulary } from "@/services/storage";
import { emitDataChanged } from "@/services/app-events";

interface WordLookupDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialQuery: string;
  readingHint?: string | null;
  sentenceContext?: string;
  sourceSession?: string;
}

function getPrimaryWord(entry: DictionaryEntry): string {
  return entry.kanji[0] ?? entry.readings[0] ?? "";
}

function getPrimaryReading(entry: DictionaryEntry): string {
  return entry.readings[0] ?? "";
}

function formatEnglishMeaningSummary(entry: DictionaryEntry): string {
  return entry.senses
    .slice(0, 2)
    .map((sense) => sense.glosses.slice(0, 3).join(", "))
    .filter(Boolean)
    .join("; ");
}

export function WordLookupDialog({
  open,
  onOpenChange,
  initialQuery,
  readingHint,
  sentenceContext = "",
  sourceSession = "dictionary",
}: WordLookupDialogProps) {
  const { t } = useI18n();
  const [queryInput, setQueryInput] = useState(initialQuery);
  const [activeQuery, setActiveQuery] = useState(initialQuery);
  const [entries, setEntries] = useState<DictionaryEntry[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [savedWords, setSavedWords] = useState<Set<string>>(new Set());
  const [savingEntryId, setSavingEntryId] = useState<string | null>(null);

  const [viTranslations, setViTranslations] = useState<
    Record<string, DictionaryGlossTranslationResult>
  >({});
  const [viLoading, setViLoading] = useState<Record<string, boolean>>({});
  const [viErrors, setViErrors] = useState<Record<string, string>>({});

  const runLookup = useCallback(
    async (term: string, hint?: string | null) => {
      const trimmed = term.trim();
      setActiveQuery(trimmed);
      if (!trimmed) {
        setEntries([]);
        setSearchError(null);
        return;
      }

      setIsSearching(true);
      setSearchError(null);
      try {
        const hits = await lookupJapaneseDictionary(trimmed, {
          readingHint: hint ?? undefined,
          limit: 12,
        });
        setEntries(hits);

        // Pre-populate any cached Vietnamese translations from SQLite without invoking the LLM
        const cachedResults = await Promise.all(
          hits.map(async (entry) => {
            try {
              const cached = await getCachedVietnameseGlosses(entry.id);
              return cached ? ([entry.id, cached] as const) : null;
            } catch {
              return null;
            }
          })
        );
        const cachedMap: Record<string, DictionaryGlossTranslationResult> = {};
        for (const item of cachedResults) {
          if (item) {
            cachedMap[item[0]] = item[1];
          }
        }
        if (Object.keys(cachedMap).length > 0) {
          setViTranslations((prev) => ({ ...prev, ...cachedMap }));
        }
      } catch (err) {
        setEntries([]);
        setSearchError(err instanceof Error ? err.message : t("dictionary.lookupFailed"));
      } finally {
        setIsSearching(false);
      }
    },
    [t]
  );

  useEffect(() => {
    if (!open) return;
    setQueryInput(initialQuery);
    setViErrors({});
    void runLookup(initialQuery, readingHint);
    void getVocabulary()
      .then((vocab) => {
        setSavedWords(new Set(vocab.map((item) => item.word)));
      })
      .catch(() => {});
  }, [initialQuery, open, readingHint, runLookup]);

  const handleSaveToFlashcards = async (entry: DictionaryEntry) => {
    const word = getPrimaryWord(entry);
    if (!word || savedWords.has(word) || savingEntryId === entry.id) return;

    setSavingEntryId(entry.id);
    try {
      const enSummary = formatEnglishMeaningSummary(entry);
      const vi = viTranslations[entry.id];
      const meaning =
        vi && vi.glosses.length > 0
          ? `${enSummary} / VI: ${vi.glosses.join("; ")}`
          : enSummary;

      await addVocabItem({
        word,
        reading: getPrimaryReading(entry),
        meaning: meaning || word,
        example: sentenceContext.trim(),
        source_session: sourceSession,
      });
      setSavedWords((prev) => {
        const next = new Set(prev);
        next.add(word);
        return next;
      });
      emitDataChanged("history-write");
    } catch (err) {
      console.error("Failed to save dictionary entry to flashcards:", err);
    } finally {
      setSavingEntryId(null);
    }
  };

  const handleTranslateVi = async (entry: DictionaryEntry, forceRefresh = false) => {
    if (viLoading[entry.id]) return;
    setViLoading((prev) => ({ ...prev, [entry.id]: true }));
    setViErrors((prev) => {
      if (!prev[entry.id]) return prev;
      const next = { ...prev };
      delete next[entry.id];
      return next;
    });
    try {
      const result = await translateDictionaryEntryToVietnamese(entry, { forceRefresh });
      setViTranslations((prev) => ({ ...prev, [entry.id]: result }));
    } catch (err) {
      setViErrors((prev) => ({
        ...prev,
        [entry.id]: err instanceof Error ? err.message : t("dictionary.viTranslateFailed"),
      }));
    } finally {
      setViLoading((prev) => ({ ...prev, [entry.id]: false }));
    }
  };

  const bareKana = isBareKanaQuery(activeQuery);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg max-h-[82vh] flex flex-col gap-3">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <BookOpen className="size-4 text-primary" />
            {t("dictionary.title")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("dictionary.subtitle")}
          </DialogDescription>
        </DialogHeader>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void runLookup(queryInput, null);
          }}
          className="flex gap-2"
        >
          <Input
            value={queryInput}
            onChange={(e) => setQueryInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isImeComposing(e)) {
                e.stopPropagation();
              }
            }}
            placeholder={t("dictionary.searchPlaceholder")}
            className="h-9 text-sm"
          />
          <Button type="submit" size="sm" variant="secondary" disabled={isSearching}>
            <Search className="size-4" />
            <span className="sr-only">{t("dictionary.search")}</span>
          </Button>
        </form>

        {bareKana && entries.length > 1 && (
          <p className="text-xs text-muted-foreground">
            {t("dictionary.kanaMatchesNote", { query: activeQuery, count: entries.length })}
          </p>
        )}

        <ScrollArea className="flex-1 min-h-[160px] max-h-[52vh] pr-3">
          {isSearching ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <BrailleLoader className="mr-2" />
              {t("app.loading")}
            </div>
          ) : searchError ? (
            <p className="py-6 text-center text-sm text-destructive">{searchError}</p>
          ) : entries.length === 0 ? (
            <div className="py-8 text-center space-y-1">
              <p className="text-sm font-medium">{t("dictionary.noResults")}</p>
              <p className="text-xs text-muted-foreground">
                {t("dictionary.noResultsHint")}
              </p>
            </div>
          ) : (
            <div className="space-y-3 pb-1">
              {entries.map((entry) => {
                const word = getPrimaryWord(entry);
                const reading = getPrimaryReading(entry);
                const altKanji = entry.kanji.slice(1, 3);
                const isSaved = savedWords.has(word);
                const isSaving = savingEntryId === entry.id;
                const viResult = viTranslations[entry.id];
                const isViLoading = Boolean(viLoading[entry.id]);
                const viError = viErrors[entry.id];

                return (
                  <div
                    key={entry.id}
                    className="rounded-xl border border-border/80 bg-card/70 p-3 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-baseline gap-2">
                          <span className="text-lg font-semibold leading-tight">{word}</span>
                          {reading && reading !== word && (
                            <span className="text-sm text-muted-foreground">{reading}</span>
                          )}
                          {entry.common && (
                            <Badge variant="success" className="text-[10px] py-0">
                              {t("dictionary.common")}
                            </Badge>
                          )}
                        </div>
                        {altKanji.length > 0 && (
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            {altKanji.join(" · ")}
                          </p>
                        )}
                        {entry.pitch_accents && entry.pitch_accents.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2">
                            {entry.pitch_accents.slice(0, 2).flatMap((pitchInfo) =>
                              pitchInfo.accents.slice(0, 2).map((downstep) => (
                                <PitchAccentDiagram
                                  key={`${entry.id}-${pitchInfo.reading}-${downstep}`}
                                  reading={pitchInfo.reading}
                                  downstep={downstep}
                                  compact
                                />
                              ))
                            )}
                          </div>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant={isSaved ? "secondary" : "outline"}
                        disabled={isSaved || isSaving}
                        onClick={() => void handleSaveToFlashcards(entry)}
                        className="h-7 px-2.5 text-xs shrink-0"
                      >
                        {isSaved ? (
                          <>
                            <Check className="size-3 mr-1" />
                            {t("feedback.added")}
                          </>
                        ) : (
                          <>
                            <Plus className="size-3 mr-1" />
                            {t("dictionary.addToFlashcards")}
                          </>
                        )}
                      </Button>
                    </div>

                    {/* English JMdict senses — ALWAYS displayed immediately */}
                    <ol className="space-y-1.5 text-xs">
                      {entry.senses.slice(0, 6).map((sense, idx) => (
                        <li key={`${entry.id}-s-${idx}`} className="leading-relaxed">
                          <span className="text-muted-foreground mr-1.5">{idx + 1}.</span>
                          {sense.pos.length > 0 && (
                            <span className="inline-block mr-1.5 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {sense.pos[0]}
                            </span>
                          )}
                          <span>{sense.glosses.join("; ")}</span>
                        </li>
                      ))}
                    </ol>

                    {/* Optional Vietnamese AI gloss translation alongside EN */}
                    <div className="border-t border-border/60 pt-2">
                      {viResult ? (
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] font-medium text-foreground">
                                Tiếng Việt
                              </span>
                              <Badge variant="outline" className="text-[10px] py-0 text-amber-600 dark:text-amber-400 border-amber-500/40">
                                {DICTIONARY_AI_DISCLAIMER_VI}
                              </Badge>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handleTranslateVi(entry, true)}
                              disabled={isViLoading}
                              title={t("common.retry")}
                              className="inline-flex items-center gap-1 text-[10px] text-muted-foreground hover:text-foreground"
                            >
                              <RotateCcw className="size-3" />
                              {viResult.model}
                            </button>
                          </div>
                          <ol className="space-y-1 text-xs text-muted-foreground">
                            {viResult.glosses
                              .slice(0, MAX_DICTIONARY_TRANSLATION_SENSES)
                              .map((gloss, idx) => (
                                <li key={`${entry.id}-vi-${idx}`}>
                                  <span className="mr-1.5">{idx + 1}.</span>
                                  <span className="text-foreground/90">{gloss}</span>
                                </li>
                              ))}
                          </ol>
                        </div>
                      ) : (
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isViLoading}
                            onClick={() => void handleTranslateVi(entry)}
                            className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                          >
                            {isViLoading ? (
                              <>
                                <BrailleLoader className="mr-1.5 text-[11px]" />
                                {t("message.translating")}
                              </>
                            ) : (
                              <>
                                <Languages className="size-3.5 mr-1.5" />
                                {t("dictionary.translateVietnamese")}
                              </>
                            )}
                          </Button>
                          <span className="text-[10px] text-muted-foreground">
                            {DICTIONARY_AI_DISCLAIMER_VI}
                          </span>
                        </div>
                      )}
                      {viError && !isViLoading && (
                        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-destructive">
                          <span className="truncate">{viError}</span>
                          <button
                            type="button"
                            className="underline shrink-0"
                            onClick={() => void handleTranslateVi(entry, true)}
                          >
                            {t("common.retry")}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </ScrollArea>

        <p className="text-[10px] text-muted-foreground border-t pt-2">
          JMdict (EDRDG) · Kanjium · CC BY-SA 4.0
        </p>
      </DialogContent>
    </Dialog>
  );
}
