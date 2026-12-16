import { useEffect, useState } from "react";
import { useI18n } from "@/i18n";
import {
  getFeedbackLanguage,
  setFeedbackLanguage,
  type FeedbackLanguage,
} from "@/services/app-config";
import { cn } from "@/lib/utils";

interface FeedbackLanguageControlProps {
  compact?: boolean;
  className?: string;
  onChange?: (language: FeedbackLanguage) => void;
}

export function FeedbackLanguageControl({
  compact = false,
  className,
  onChange,
}: FeedbackLanguageControlProps) {
  const { t } = useI18n();
  const [language, setLanguage] = useState<FeedbackLanguage>(() => getFeedbackLanguage());

  useEffect(() => {
    const sync = () => setLanguage(getFeedbackLanguage());
    window.addEventListener("tama-config-changed", sync);
    return () => window.removeEventListener("tama-config-changed", sync);
  }, []);

  const handleChange = (next: FeedbackLanguage) => {
    setFeedbackLanguage(next);
    setLanguage(next);
    onChange?.(next);
  };

  return (
    <label
      className={cn(
        "inline-flex items-center gap-1.5 text-xs text-muted-foreground",
        className
      )}
    >
      {!compact && <span className="font-medium text-foreground">{t("feedback.languageLabel")}</span>}
      <select
        aria-label={t("feedback.languageLabel")}
        value={language}
        onChange={(event) => handleChange(event.target.value as FeedbackLanguage)}
        className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground shadow-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <option value="auto">{t("feedback.languageAuto")}</option>
        <option value="en">{t("feedback.languageEn")}</option>
        <option value="es">{t("feedback.languageEs")}</option>
        <option value="vi">{t("feedback.languageVi")}</option>
      </select>
    </label>
  );
}
