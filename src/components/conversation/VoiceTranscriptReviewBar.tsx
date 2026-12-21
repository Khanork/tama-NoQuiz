import { useEffect, useRef, useState } from "react";
import { AlertTriangle, RotateCcw, Send, Square, Volume2, X } from "lucide-react";
import { SentencePitchStrip } from "@/components/japanese/PitchAccentDiagram";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { shouldSubmitOnEnter } from "@/lib/ime";
import { playReferenceAccentAudio } from "@/lib/voice-reference-audio";
import {
  lookupSentencePitchAccents,
  type SentencePitchToken,
} from "@/services/japanese";
import { stopCurrentAudio } from "@/services/tts";
import type { AsrConfidence } from "@/types";

interface VoiceTranscriptReviewBarProps {
  rawTranscript: string;
  confidence?: AsrConfidence;
  showAccentPractice?: boolean;
  ttsAvailable?: boolean;
  onConfirm: (editedText: string) => void;
  onReRecord: () => void;
  onCancel: () => void;
}

export function VoiceTranscriptReviewBar({
  rawTranscript,
  confidence,
  showAccentPractice = false,
  ttsAvailable = true,
  onConfirm,
  onReRecord,
  onCancel,
}: VoiceTranscriptReviewBarProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(rawTranscript);
  const [pitchTokens, setPitchTokens] = useState<SentencePitchToken[]>([]);
  const [isPlayingReference, setIsPlayingReference] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isPlayingRefRef = useRef(false);

  useEffect(() => {
    setDraft(rawTranscript);
    textareaRef.current?.focus();
  }, [rawTranscript]);

  useEffect(() => {
    if (!showAccentPractice) {
      return;
    }

    const trimmed = draft.trim();
    if (!trimmed) {
      const clearId = window.setTimeout(() => setPitchTokens([]), 0);
      return () => window.clearTimeout(clearId);
    }

    let cancelled = false;
    const timerId = window.setTimeout(() => {
      void lookupSentencePitchAccents(trimmed)
        .then((tokens) => {
          if (!cancelled) {
            setPitchTokens(tokens);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setPitchTokens([]);
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [draft, showAccentPractice]);

  useEffect(() => {
    return () => {
      if (isPlayingRefRef.current) {
        isPlayingRefRef.current = false;
        stopCurrentAudio();
      }
    };
  }, []);

  const stopReferenceIfPlaying = () => {
    if (isPlayingRefRef.current) {
      isPlayingRefRef.current = false;
      setIsPlayingReference(false);
      stopCurrentAudio();
    }
  };

  const handleToggleReference = () => {
    if (isPlayingRefRef.current) {
      stopReferenceIfPlaying();
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed || !ttsAvailable) return;

    isPlayingRefRef.current = true;
    setIsPlayingReference(true);
    void playReferenceAccentAudio(trimmed)
      .catch((err) => {
        console.error("Failed to play reference accent audio:", err);
      })
      .finally(() => {
        isPlayingRefRef.current = false;
        setIsPlayingReference(false);
      });
  };

  const uncertainSpans =
    confidence?.lowConfidenceSpans
      .map((span) => span.text.trim())
      .filter(Boolean)
      .slice(0, 6) ?? [];

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    stopReferenceIfPlaying();
    onConfirm(trimmed);
  };

  const handleCancel = () => {
    stopReferenceIfPlaying();
    onCancel();
  };

  const handleReRecord = () => {
    stopReferenceIfPlaying();
    onReRecord();
  };

  return (
    <div className="mx-4 mb-2 rounded-2xl border border-border/80 bg-background/95 p-3 shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/90">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">
            {t("voiceReview.barTitle")}
          </span>
          {confidence?.lowConfidence && (
            <Badge variant="warning" className="text-[11px]">
              <AlertTriangle className="mr-1 size-3" />
              {t("voiceReview.lowConfidenceBadge")}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          onClick={handleCancel}
          title={t("voiceReview.cancel")}
          aria-label={t("voiceReview.cancel")}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      {uncertainSpans.length > 0 && (
        <p className="mb-2 text-xs text-amber-600 dark:text-amber-400">
          {t("voiceReview.uncertainSpans", {
            spans: uncertainSpans.join("・"),
          })}
        </p>
      )}

      <Textarea
        ref={textareaRef}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            handleCancel();
            return;
          }
          if (shouldSubmitOnEnter(event)) {
            event.preventDefault();
            handleSubmit();
          }
        }}
        placeholder={t("voiceReview.placeholder")}
        className="min-h-[56px] resize-none text-sm"
      />

      {showAccentPractice && (
        <div className="mt-2 space-y-1.5">
          {draft.trim() && pitchTokens.length > 0 && (
            <SentencePitchStrip tokens={pitchTokens} />
          )}
          <p className="text-[11px] leading-snug text-muted-foreground">
            {t("voiceReview.accentDisclaimer")}
          </p>
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {showAccentPractice && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!isPlayingReference && (!ttsAvailable || !draft.trim())}
              title={
                !ttsAvailable ? t("voiceReview.referenceUnavailable") : undefined
              }
              onClick={handleToggleReference}
            >
              {isPlayingReference ? (
                <>
                  <Square className="mr-1.5 size-3 fill-current" />
                  {t("voiceReview.stopReference")}
                </>
              ) : (
                <>
                  <Volume2 className="mr-1.5 size-3.5" />
                  {t("voiceReview.playReference")}
                </>
              )}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={handleCancel}>
            {t("voiceReview.cancel")}
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={handleReRecord}>
            <RotateCcw className="mr-1.5 size-3.5" />
            {t("voiceReview.reRecord")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!draft.trim()}
            onClick={handleSubmit}
          >
            <Send className="mr-1.5 size-3.5" />
            {t("voiceReview.send")}
          </Button>
        </div>
      </div>
    </div>
  );
}
