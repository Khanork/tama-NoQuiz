import type { FeedbackLanguage } from "@/types";

export type { FeedbackLanguage } from "@/types";

export const API_ONBOARDING_DISMISSED_KEY = "tama_api_onboarding_dismissed";
export const APP_LOCALE_KEY = "tama_app_locale";
export const SHOW_FURIGANA_KEY = "tama_show_furigana";
export const FEEDBACK_LANGUAGE_KEY = "tama_feedback_language";

function emitConfigChanged(): void {
  window.dispatchEvent(new Event("tama-config-changed"));
}

export type SupportedAppLocale = "en" | "es";

export function getSupportedAppLocale(locale: string | null | undefined): SupportedAppLocale | null {
  if (!locale) return null;
  const normalized = locale.toLowerCase();
  if (normalized === "en" || normalized.startsWith("en-")) return "en";
  if (normalized === "es" || normalized.startsWith("es-")) return "es";
  return null;
}

export function getInitialAppLocale(): SupportedAppLocale {
  return getSupportedAppLocale(window.navigator.language) ?? "en";
}

export function getAppLocale(): SupportedAppLocale {
  return getSupportedAppLocale(localStorage.getItem(APP_LOCALE_KEY)) ?? getInitialAppLocale();
}

export function setAppLocale(locale: SupportedAppLocale): void {
  localStorage.setItem(APP_LOCALE_KEY, locale);
  emitConfigChanged();
}

export function isApiOnboardingDismissed(): boolean {
  return localStorage.getItem(API_ONBOARDING_DISMISSED_KEY) === "1";
}

export function setApiOnboardingDismissed(dismissed: boolean): void {
  if (dismissed) {
    localStorage.setItem(API_ONBOARDING_DISMISSED_KEY, "1");
    emitConfigChanged();
    return;
  }

  localStorage.removeItem(API_ONBOARDING_DISMISSED_KEY);
  emitConfigChanged();
}

export function getShowFurigana(): boolean {
  const stored = localStorage.getItem(SHOW_FURIGANA_KEY);
  if (stored === "0") return false;
  return true;
}

export function setShowFurigana(enabled: boolean): void {
  localStorage.setItem(SHOW_FURIGANA_KEY, enabled ? "1" : "0");
  emitConfigChanged();
}

const VALID_FEEDBACK_LANGUAGES: ReadonlySet<string> = new Set(["auto", "en", "es", "vi"]);

export function getFeedbackLanguage(): FeedbackLanguage {
  const stored = localStorage.getItem(FEEDBACK_LANGUAGE_KEY);
  if (stored && VALID_FEEDBACK_LANGUAGES.has(stored)) {
    return stored as FeedbackLanguage;
  }
  return "auto";
}

export function setFeedbackLanguage(language: FeedbackLanguage): void {
  localStorage.setItem(FEEDBACK_LANGUAGE_KEY, language);
  emitConfigChanged();
}

export function resolveFeedbackLanguage(
  appLocale: SupportedAppLocale,
  preference: FeedbackLanguage = getFeedbackLanguage()
): Exclude<FeedbackLanguage, "auto"> {
  if (preference === "auto") {
    return appLocale;
  }
  return preference;
}
