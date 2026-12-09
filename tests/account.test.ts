import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_BUNDLE_SCHEMA_VERSION,
  applyAccountPreferences,
  getAccountPreferences,
  validateAccountBundle,
} from "@/services/account";
import { installMockBrowserStorage } from "./helpers/browser-env";

function makeLegacyBackupObject() {
  return {
    schemaVersion: ACCOUNT_BUNDLE_SCHEMA_VERSION,
    exportedAt: "2026-01-10T10:00:00.000Z",
    appVersion: "1.3.9",
    profile: {
      jlpt_level: "N4",
      auto_adjust_level: false,
      estimated_level: "intermediate",
      response_length: "natural",
      include_flashcard_vocab_in_conversations: true,
      interests: ["food"],
      topics_covered: ["cafe"],
      recent_struggles: ["particles"],
      total_sessions: 3,
    },
    sessions: [],
    // Legacy v1.3.9 vocabulary entry intentionally omits `repetitions`
    vocabulary: [
      {
        id: "v-legacy-1",
        word: "予約",
        reading: "よやく",
        meaning: "reservation",
        example: "ホテルを予約しました。",
        source_session: "2026-01-09",
        interval: 6,
        ease_factor: 2.5,
        next_review: "2026-01-15",
        times_seen_in_conversation: 1,
        times_reviewed: 2,
      },
    ],
    ongoingChats: [],
    customScenarios: [],
    // Legacy v1.3.9 preferences intentionally omits `voiceInputMode`
    preferences: {
      appLocale: "en",
      apiOnboardingDismissed: true,
      llmProvider: "anthropic",
      openRouterModel: "anthropic/claude-sonnet-4",
      displayMode: "dark",
      ttsEngine: "voicevox",
      ttsVoiceId: "2",
      sbv2BaseUrl: "http://localhost:5001",
      transcriptionEngine: "local",
    },
  };
}

describe("account.ts", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accepts legacy v1.3.9 backups without vocab.repetitions or preferences.voiceInputMode", () => {
    const legacy = makeLegacyBackupObject();
    const validated = validateAccountBundle(legacy);
    expect(validated.vocabulary).toHaveLength(1);
    expect(validated.vocabulary[0].word).toBe("予約");
    expect(validated.preferences.voiceInputMode).toBeUndefined();
  });

  it("accepts modern backups containing repetitions and voiceInputMode", () => {
    const modern = makeLegacyBackupObject();
    Object.assign(modern.vocabulary[0], { repetitions: 3 });
    Object.assign(modern.preferences, { voiceInputMode: "push-to-talk" });

    const validated = validateAccountBundle(modern);
    expect(validated.vocabulary[0].repetitions).toBe(3);
    expect(validated.preferences.voiceInputMode).toBe("push-to-talk");
  });

  it("rejects invalid schemaVersion, corrupt vocab items, or invalid voiceInputMode", () => {
    expect(() => validateAccountBundle(null)).toThrow(/valid account object/i);
    expect(() =>
      validateAccountBundle({ ...makeLegacyBackupObject(), schemaVersion: 2 })
    ).toThrow(/not supported/i);

    const badVoiceMode = makeLegacyBackupObject();
    Object.assign(badVoiceMode.preferences, { voiceInputMode: "invalid-mode" });
    expect(() => validateAccountBundle(badVoiceMode)).toThrow(/missing required/i);

    const badRepetitions = makeLegacyBackupObject();
    Object.assign(badRepetitions.vocabulary[0], { repetitions: "two" });
    expect(() => validateAccountBundle(badRepetitions)).toThrow(/missing required/i);
  });

  it("round-trips AccountPreferences including voiceInputMode through localStorage", () => {
    installMockBrowserStorage();

    applyAccountPreferences({
      appLocale: "es",
      apiOnboardingDismissed: true,
      llmProvider: "openrouter",
      openRouterModel: "openai/gpt-4o-mini",
      localBaseUrl: "http://localhost:11434/v1",
      localModel: "qwen2.5",
      reasoningPreference: "low",
      automaticModelRecovery: false,
      displayMode: "dark",
      ttsEngine: "sbv2",
      ttsVoiceId: "0:Speaker:Neutral",
      ttsSpeechRate: 1.2,
      sbv2BaseUrl: "http://127.0.0.1:5001",
      transcriptionEngine: "openai",
      voiceInputMode: "push-to-talk",
    });

    const loaded = getAccountPreferences();
    expect(loaded).toMatchObject({
      appLocale: "es",
      apiOnboardingDismissed: true,
      llmProvider: "openrouter",
      openRouterModel: "openai/gpt-4o-mini",
      localBaseUrl: "http://localhost:11434/v1",
      localModel: "qwen2.5",
      reasoningPreference: "low",
      automaticModelRecovery: false,
      displayMode: "dark",
      ttsEngine: "sbv2",
      ttsVoiceId: "0:Speaker:Neutral",
      ttsSpeechRate: 1.2,
      sbv2BaseUrl: "http://127.0.0.1:5001",
      transcriptionEngine: "openai",
      voiceInputMode: "push-to-talk",
    });
  });
});
