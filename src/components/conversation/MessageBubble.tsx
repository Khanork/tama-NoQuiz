import { useState } from "react";
import { JapaneseText } from "@/components/japanese/JapaneseText";
import { useShowFurigana } from "@/hooks/useShowFurigana";
import { translateJapaneseText } from "@/services/claude";
import { SimpleMarkdown } from "@/lib/simple-markdown";
import { speak } from "@/services/tts";
import { BrailleLoader } from "@/components/ui/braille-loader";
import { AlertTriangle, Check, Copy, Languages, Volume2 } from "lucide-react";
import { useI18n } from "@/i18n";
import type { AppLocale } from "@/types";
import type { Message } from "@/types";

interface MessageBubbleProps {
  message: Message;
  isSpeaking?: boolean;
  layout?: "default" | "sensei-like";
}

export function MessageBubble({
  message,
  isSpeaking: externalSpeaking,
  layout = "default",
}: MessageBubbleProps) {
  const { locale, t } = useI18n();
  const [showFurigana] = useShowFurigana();
  const [translations, setTranslations] = useState<Partial<Record<AppLocale, string>>>({});
  const [translationErrors, setTranslationErrors] = useState<Partial<Record<AppLocale, string>>>({});
  const [isTranslating, setIsTranslating] = useState(false);
  const [showTranslation, setShowTranslation] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isCopied, setIsCopied] = useState(false);

  const isUser = message.role === "user";
  const isAssistant = message.role === "assistant";
  const showGlow = isAssistant && (isPlaying || externalSpeaking);
  const translation = translations[locale];
  const translationError = translationErrors[locale];
  const targetLanguage = t(locale === "es" ? "common.spanish" : "common.english");
  const isSenseiLike = layout === "sensei-like";
  const uncertainSpans = isUser
    ? Array.from(
        new Set(
          (message.asrConfidence?.lowConfidenceSpans ?? [])
            .map((span) => span.text.trim())
            .filter(Boolean)
        )
      ).slice(0, 4)
    : [];

  const handleTranslate = async (forceRetry = false) => {
    if (!forceRetry && translation) {
      setShowTranslation(!showTranslation);
      return;
    }

    setIsTranslating(true);
    setTranslationErrors((prev) => {
      if (!prev[locale]) return prev;
      const next = { ...prev };
      delete next[locale];
      return next;
    });
    try {
      const result = await translateJapaneseText(message.content, locale);
      setTranslations((prev) => ({ ...prev, [locale]: result }));
      setShowTranslation(true);
    } catch (err) {
      console.error("Translation error:", err);
      setTranslationErrors((prev) => ({ ...prev, [locale]: t("message.failedToTranslate") }));
      setShowTranslation(true);
    } finally {
      setIsTranslating(false);
    }
  };

  const handleReplay = async () => {
    setIsPlaying(true);
    try {
      await speak(message.content);
    } catch (err) {
      console.error("Replay error:", err);
    } finally {
      setIsPlaying(false);
    }
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = message.content;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "absolute";
      textarea.style.left = "-9999px";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
    }

    setIsCopied(true);
    window.setTimeout(() => setIsCopied(false), 1600);
  };

  return (
    <div className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
      <div
        className={`relative ${
          isUser
            ? "max-w-[88%]"
            : isSenseiLike
              ? "w-full"
              : "max-w-[80%]"
        } ${showGlow ? "speaking-glow" : ""}`}
      >
        {showGlow && (
          <div
            className="absolute -inset-[2px] rounded-xl opacity-75 blur-[3px] animate-gradient-rotate"
            style={{
              background:
                "conic-gradient(from var(--gradient-angle, 0deg), var(--info), var(--primary), var(--review-again), var(--info))",
            }}
          />
        )}
        <div
          className={`relative rounded-xl px-4 py-2 ${
            isUser ? "bg-primary text-primary-foreground" : "bg-muted"
          }`}
        >
          <div className={isSenseiLike ? "text-sm" : "text-lg"}>
            <JapaneseText
              text={message.content}
              showFurigana={showFurigana}
              sourceSession="conversation"
            />
          </div>

          {isUser && uncertainSpans.length > 0 && (
            <div className="mt-1.5 flex items-center justify-end gap-1.5 border-t border-primary-foreground/15 pt-1 text-[11px] text-primary-foreground/85">
              <AlertTriangle className="size-3 shrink-0 opacity-80" />
              <span className="truncate">
                {t("voiceReview.uncertainSpans", {
                  spans: uncertainSpans.join("・"),
                })}
              </span>
              <button
                type="button"
                className="inline-flex size-5 shrink-0 items-center justify-center rounded hover:bg-primary-foreground/15"
                onClick={handleReplay}
                disabled={isPlaying}
                title={t("voiceReview.playReference")}
                aria-label={t("voiceReview.playReference")}
              >
                {isPlaying ? (
                  <BrailleLoader className="text-[10px]" />
                ) : (
                  <Volume2 className="size-3" />
                )}
              </button>
            </div>
          )}

          {isAssistant && (
            <>
              {showTranslation && translation && (
                <div className="mt-2 border-t border-current/20 pt-2 text-sm opacity-80 italic">
                  <SimpleMarkdown content={translation} />
                </div>
              )}
              {showTranslation && !translation && translationError && !isTranslating && (
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-current/20 pt-2 text-xs text-destructive">
                  <span>{translationError}</span>
                  <button
                    type="button"
                    className="underline underline-offset-2 hover:opacity-80"
                    onClick={() => void handleTranslate(true)}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              )}
              <div className="flex items-center justify-end mt-2">
                <div className="flex gap-1">
                  <button
                    type="button"
                    className="hover:bg-foreground/5 inline-flex size-7 items-center justify-center rounded opacity-60 transition-opacity hover:opacity-100"
                    onClick={handleReplay}
                    disabled={isPlaying}
                    title={t("message.replayAudio")}
                    data-1p-ignore
                  >
                    {isPlaying ? (
                      <BrailleLoader className="text-[13px]" />
                    ) : (
                      <Volume2 className="size-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="hover:bg-foreground/5 inline-flex size-7 items-center justify-center rounded opacity-60 transition-opacity hover:opacity-100"
                    onClick={() => void handleTranslate()}
                    disabled={isTranslating}
                    title={
                      showTranslation && translation
                        ? t("message.showJapanese")
                        : t("message.translateToLanguage", { language: targetLanguage })
                    }
                    data-1p-ignore
                  >
                    {isTranslating ? (
                      <BrailleLoader className="text-[13px]" />
                    ) : (
                      <Languages className="size-3.5" />
                    )}
                  </button>
                  <button
                    type="button"
                    className="hover:bg-foreground/5 inline-flex size-7 items-center justify-center rounded opacity-60 transition-opacity hover:opacity-100"
                    onClick={handleCopy}
                    title={t("common.copy")}
                    data-1p-ignore
                  >
                    {isCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    <span className="sr-only">{t("common.copy")}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
