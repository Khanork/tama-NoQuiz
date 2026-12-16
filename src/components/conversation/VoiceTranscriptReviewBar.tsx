import { useEffect, useRef, useState } from "react";
import { AlertTriangle, RotateCcw, Send, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { shouldSubmitOnEnter } from "@/lib/ime";
import type { AsrConfidence } from "@/types";

interface VoiceTranscriptReviewBarProps {
  rawTranscript: string;
  confidence?: AsrConfidence;
  onConfirm: (editedText: string) => void;
  onReRecord: () => void;
  onCancel: () => void;
}

export function VoiceTranscriptReviewBar({
  rawTranscript,
  confidence,
  onConfirm,
  onReRecord,
  onCancel,
}: VoiceTranscriptReviewBarProps) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(rawTranscript);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setDraft(rawTranscript);
    textareaRef.current?.focus();
  }, [rawTranscript]);

  const uncertainSpans =
    confidence?.lowConfidenceSpans
      .map((span) => span.text.trim())
      .filter(Boolean)
      .slice(0, 6) ?? [];

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    onConfirm(trimmed);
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
          onClick={onCancel}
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
            onCancel();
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

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
          {t("voiceReview.cancel")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onReRecord}>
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
  );
}
