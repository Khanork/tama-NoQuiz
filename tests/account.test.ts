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

  it("accepts legacy v1.3.9 backups without vocab.repetitions, voiceInputMode, localToolsEnabled, or taskModelRouting", () => {
    const legacy = makeLegacyBackupObject();
    const validated = validateAccountBundle(legacy);
    expect(validated.vocabulary).toHaveLength(1);
    expect(validated.vocabulary[0].word).toBe("予約");
    expect(validated.preferences.voiceInputMode).toBeUndefined();
    expect(validated.preferences.localToolsEnabled).toBeUndefined();
    expect(validated.preferences.taskModelRouting).toBeUndefined();
    expect(validated.preferences.whisperModel).toBeUndefined();
    expect(validated.preferences.whisperCpuThreads).toBeUndefined();
    expect(validated.preferences.voicevoxCpuThreads).toBeUndefined();
  });

  it("accepts modern backups containing repetitions, voiceInputMode, localToolsEnabled, and taskModelRouting", () => {
    const modern = makeLegacyBackupObject();
    Object.assign(modern.vocabulary[0], { repetitions: 3 });
    Object.assign(modern.preferences, {
      voiceInputMode: "push-to-talk",
      localToolsEnabled: true,
      whisperModel: "small-q5_1",
      whisperCpuThreads: 3,
      voicevoxCpuThreads: 4,
      taskModelRouting: {
        feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
        quiz: { provider: "anthropic" },
      },
    });

    const validated = validateAccountBundle(modern);
    expect(validated.vocabulary[0].repetitions).toBe(3);
    expect(validated.preferences.voiceInputMode).toBe("push-to-talk");
    expect(validated.preferences.localToolsEnabled).toBe(true);
    expect(validated.preferences.whisperModel).toBe("small-q5_1");
    expect(validated.preferences.whisperCpuThreads).toBe(3);
    expect(validated.preferences.voicevoxCpuThreads).toBe(4);
    expect(validated.preferences.taskModelRouting).toEqual({
      feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
      quiz: { provider: "anthropic" },
    });
  });

  it("rejects invalid schemaVersion, corrupt vocab items, invalid voiceInputMode, or invalid taskModelRouting", () => {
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

    const badRoutingTask = makeLegacyBackupObject();
    Object.assign(badRoutingTask.preferences, {
      taskModelRouting: { unknownTask: { provider: "local" } },
    });
    expect(() => validateAccountBundle(badRoutingTask)).toThrow(/missing required/i);

    const badRoutingProvider = makeLegacyBackupObject();
    Object.assign(badRoutingProvider.preferences, {
      taskModelRouting: { feedback: { provider: "invalid-provider" } },
    });
    expect(() => validateAccountBundle(badRoutingProvider)).toThrow(/missing required/i);

    const badWhisperModel = makeLegacyBackupObject();
    Object.assign(badWhisperModel.preferences, { whisperModel: "huge-v99" });
    expect(() => validateAccountBundle(badWhisperModel)).toThrow(/missing required/i);

    const badVoicevoxThreads = makeLegacyBackupObject();
    Object.assign(badVoicevoxThreads.preferences, { voicevoxCpuThreads: 0 });
    expect(() => validateAccountBundle(badVoicevoxThreads)).toThrow(/missing required/i);

    const badWhisperThreads = makeLegacyBackupObject();
    Object.assign(badWhisperThreads.preferences, { whisperCpuThreads: -2 });
    expect(() => validateAccountBundle(badWhisperThreads)).toThrow(/missing required/i);
  });

  it("round-trips AccountPreferences including voiceInputMode, localToolsEnabled, and taskModelRouting", () => {
    installMockBrowserStorage();

    applyAccountPreferences({
      appLocale: "es",
      apiOnboardingDismissed: true,
      llmProvider: "local",
      openRouterModel: "openai/gpt-4o-mini",
      localBaseUrl: "http://127.0.0.1:11434/v1",
      localModel: "gemma4:e2b",
      localToolsEnabled: true,
      taskModelRouting: {
        feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
        quiz: { provider: "anthropic" },
      },
      reasoningPreference: "low",
      automaticModelRecovery: false,
      displayMode: "dark",
      ttsEngine: "sbv2",
      ttsVoiceId: "0:Speaker:Neutral",
      ttsSpeechRate: 1.2,
      voicevoxCpuThreads: 4,
      sbv2BaseUrl: "http://127.0.0.1:5001",
      transcriptionEngine: "openai",
      whisperModel: "base",
      whisperCpuThreads: 3,
      voiceInputMode: "push-to-talk",
    });

    const loaded = getAccountPreferences();
    expect(loaded).toMatchObject({
      appLocale: "es",
      apiOnboardingDismissed: true,
      llmProvider: "local",
      openRouterModel: "openai/gpt-4o-mini",
      localBaseUrl: "http://127.0.0.1:11434/v1",
      localModel: "gemma4:e2b",
      localToolsEnabled: true,
      taskModelRouting: {
        feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
        quiz: { provider: "anthropic" },
      },
      reasoningPreference: "low",
      automaticModelRecovery: false,
      displayMode: "dark",
      ttsEngine: "sbv2",
      ttsVoiceId: "0:Speaker:Neutral",
      ttsSpeechRate: 1.2,
      voicevoxCpuThreads: 4,
      sbv2BaseUrl: "http://127.0.0.1:5001",
      transcriptionEngine: "openai",
      whisperModel: "base",
      whisperCpuThreads: 3,
      voiceInputMode: "push-to-talk",
    });

    // Restoring a legacy backup without localToolsEnabled / taskModelRouting / whisperModel resets them cleanly
    applyAccountPreferences(makeLegacyBackupObject().preferences as Parameters<typeof applyAccountPreferences>[0]);
    const afterLegacyRestore = getAccountPreferences();
    expect(afterLegacyRestore.localToolsEnabled).toBe(false);
    expect(afterLegacyRestore.taskModelRouting).toBeUndefined();
    expect(afterLegacyRestore.whisperModel).toBe("small");
    expect(afterLegacyRestore.whisperCpuThreads).toBeNull();
    expect(afterLegacyRestore.voicevoxCpuThreads).toBeNull();
  });
});
