import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  ACCOUNT_BUNDLE_SCHEMA_VERSION,
  applyAccountPreferences,
  buildAccountBundle,
  getAccountPreferences,
  validateAccountBundle,
} from "@/services/account";
import { getFeedbackLanguage, setFeedbackLanguage } from "@/services/app-config";
import { getFontScale, setFontScale } from "@/services/display";
import { getStoredVoiceTuning, setStoredVoiceTuning } from "@/services/tts";
import {
  getConversationAccentPractice,
  getVoiceTranscriptReviewMode,
  setConversationAccentPractice,
  setVoiceTranscriptReviewMode,
} from "@/services/voice-input";
import { formatSenseiMessageForModel } from "@/services/sensei";
import { installMockBrowserStorage } from "./helpers/browser-env";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@/services/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/storage")>();
  return {
    ...actual,
    getUserProfile: vi.fn(async () => ({
      jlpt_level: "N4" as const,
      auto_adjust_level: false,
      estimated_level: "intermediate",
      response_length: "natural" as const,
      include_flashcard_vocab_in_conversations: true,
      interests: ["food"],
      topics_covered: ["cafe"],
      recent_struggles: ["particles"],
      total_sessions: 1,
    })),
    getSessions: vi.fn(async () => []),
    getFlashcardReviewSessions: vi.fn(async () => []),
    getVocabulary: vi.fn(async () => []),
    getOngoingChats: vi.fn(async () => []),
    getCustomScenarios: vi.fn(async () => []),
    getStudyPlans: vi.fn(async () => []),
    getShadowScripts: vi.fn(async () => []),
    getSenseiThreads: vi.fn(async () => []),
  };
});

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
    expect(validated.preferences.voicevoxVoiceTuning).toBeUndefined();
    expect(validated.preferences.conversationAccentPractice).toBeUndefined();
    expect(validated.preferences.voiceTranscriptReview).toBeUndefined();
    expect(validated.preferences.feedbackLanguage).toBeUndefined();
    expect(validated.preferences.fontScale).toBeUndefined();
  });

  it("round-trips voiceTranscriptReview, feedbackLanguage, and fontScale while keeping current values on legacy backups", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_app_locale", "en");

    // Defaults
    expect(getVoiceTranscriptReviewMode()).toBe("low-confidence");
    expect(getFeedbackLanguage()).toBe("auto");
    expect(getFontScale()).toBe(100);

    // Export captures custom values
    setVoiceTranscriptReviewMode("always");
    setFeedbackLanguage("vi");
    setFontScale(125);
    const exportedPrefs = getAccountPreferences();
    expect(exportedPrefs.voiceTranscriptReview).toBe("always");
    expect(exportedPrefs.feedbackLanguage).toBe("vi");
    expect(exportedPrefs.fontScale).toBe(125);

    // Modern backup restores and clamps out-of-range fontScale
    const modern = makeLegacyBackupObject();
    Object.assign(modern.preferences, {
      voiceTranscriptReview: "off",
      feedbackLanguage: "es",
      fontScale: 999,
    });
    const validatedModern = validateAccountBundle(modern);
    expect(validatedModern.preferences.voiceTranscriptReview).toBe("off");
    expect(validatedModern.preferences.feedbackLanguage).toBe("es");
    expect(validatedModern.preferences.fontScale).toBe(200);

    await applyAccountPreferences(validatedModern.preferences);
    expect(getVoiceTranscriptReviewMode()).toBe("off");
    expect(getFeedbackLanguage()).toBe("es");
    expect(getFontScale()).toBe(200);

    // Legacy backup omitting all 3 fields must NOT overwrite current values
    setVoiceTranscriptReviewMode("always");
    setFeedbackLanguage("vi");
    setFontScale(115);
    const legacy = makeLegacyBackupObject();
    const validatedLegacy = validateAccountBundle(legacy);
    await applyAccountPreferences(validatedLegacy.preferences);
    expect(getVoiceTranscriptReviewMode()).toBe("always");
    expect(getFeedbackLanguage()).toBe("vi");
    expect(getFontScale()).toBe(115);
  });

  it("round-trips conversationAccentPractice and preserves existing value on legacy backups", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_app_locale", "en");

    // Default OFF
    expect(getConversationAccentPractice()).toBe(false);
    expect(getAccountPreferences().conversationAccentPractice).toBe(false);

    // Turn ON and round-trip through validate + apply
    setConversationAccentPractice(true);
    const prefsOn = getAccountPreferences();
    expect(prefsOn.conversationAccentPractice).toBe(true);

    const modern = makeLegacyBackupObject();
    Object.assign(modern.preferences, { conversationAccentPractice: true });
    const validatedModern = validateAccountBundle(modern);
    expect(validatedModern.preferences.conversationAccentPractice).toBe(true);

    setConversationAccentPractice(false);
    await applyAccountPreferences(validatedModern.preferences);
    expect(getConversationAccentPractice()).toBe(true);

    // Legacy backup omitting field validates cleanly and does not overwrite current value
    const legacy = makeLegacyBackupObject();
    const validatedLegacy = validateAccountBundle(legacy);
    expect(validatedLegacy.preferences.conversationAccentPractice).toBeUndefined();
    await applyAccountPreferences(validatedLegacy.preferences);
    expect(getConversationAccentPractice()).toBe(true);
  });

  it("round-trips voicevoxVoiceTuning in backups and clamps dirty restore values", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_app_locale", "en");
    setStoredVoiceTuning("2", { pitchScale: 0.06, intonationScale: 1.25 });

    const prefs = getAccountPreferences();
    expect(prefs.voicevoxVoiceTuning).toEqual({
      "2": { pitchScale: 0.06, intonationScale: 1.25 },
    });

    const dirtyBackup = makeLegacyBackupObject();
    Object.assign(dirtyBackup.preferences, {
      voicevoxVoiceTuning: {
        "2": { pitchScale: 99, intonationScale: -5 },
        "11": { pitchScale: "bad", intonationScale: Number.POSITIVE_INFINITY },
        "74": { pitchScale: Number.NaN, intonationScale: 1.13 },
        "   ": { pitchScale: 0.1, intonationScale: 1.2 },
      },
    });

    const validated = validateAccountBundle(dirtyBackup);
    expect(validated.preferences.voicevoxVoiceTuning).toEqual({
      "2": { pitchScale: 0.15, intonationScale: 0.5 },
      "74": { pitchScale: 0, intonationScale: 1.15 },
    });

    await applyAccountPreferences(validated.preferences);
    expect(getStoredVoiceTuning("2")).toEqual({ pitchScale: 0.15, intonationScale: 0.5 });
    expect(getStoredVoiceTuning("11")).toEqual({ pitchScale: 0, intonationScale: 1 });
    expect(getStoredVoiceTuning("74")).toEqual({ pitchScale: 0, intonationScale: 1.15 });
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
        sensei: { provider: "anthropic" },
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
      sensei: { provider: "anthropic" },
    });
  });

  it("accepts legacy backups containing quizzes, taskModelRouting.quiz, and Sensei open_quiz actions without error", async () => {
    installMockBrowserStorage();
    const legacyWithQuiz = {
      ...makeLegacyBackupObject(),
      quizzes: [
        {
          id: "quiz-legacy-1",
          title: "Old N5 Quiz",
          instructions: "Choose one",
          questions: [],
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      senseiThreads: [
        {
          id: "thread-legacy-1",
          summary: "",
          createdAt: "2026-01-01T00:00:00Z",
          lastActiveAt: "2026-01-01T00:05:00Z",
          totalMessages: 1,
          messages: [
            {
              id: "msg-legacy-quiz",
              role: "assistant",
              content: "I created an N5 quiz for you.",
              timestamp: "2026-01-01T00:05:00Z",
              action: {
                type: "open_quiz",
                quizId: "quiz-legacy-1",
                label: "Open quiz",
              },
            },
          ],
        },
      ],
    };
    Object.assign(legacyWithQuiz.preferences, {
      taskModelRouting: {
        feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
        quiz: { provider: "anthropic" },
      },
    });

    const validated = validateAccountBundle(legacyWithQuiz);
    // Legacy quizzes are ignored, and taskModelRouting.quiz is stripped cleanly
    expect(validated.quizzes).toBeUndefined();
    expect(validated.preferences.taskModelRouting).toEqual({
      feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
    });
    expect(validated.senseiThreads).toHaveLength(1);

    // Applying restored preferences persists only active routing tasks
    await applyAccountPreferences(validated.preferences);
    const prefs = getAccountPreferences();
    expect(prefs.taskModelRouting).toEqual({
      feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
    });

    // Legacy Sensei message with open_quiz action formats cleanly as plain text without crashing
    const legacyMsg = validated.senseiThreads![0].messages[0];
    expect(formatSenseiMessageForModel(legacyMsg)).toEqual({
      id: "msg-legacy-quiz",
      role: "assistant",
      content: "I created an N5 quiz for you.",
      timestamp: "2026-01-01T00:05:00Z",
    });
  });

  it("omits quizzes and legacy taskModelRouting.quiz from newly exported account bundles", async () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_app_locale", "en");
    localStorage.setItem(
      "tama_task_model_routing",
      JSON.stringify({
        feedback: { provider: "anthropic" },
        quiz: { provider: "openrouter" },
      })
    );

    const exported = await buildAccountBundle();
    expect("quizzes" in exported).toBe(false);
    expect(exported.preferences.taskModelRouting).toEqual({
      feedback: { provider: "anthropic" },
    });
    expect(JSON.stringify(exported)).not.toContain('"quiz"');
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

    const overMaxVoicevoxThreads = makeLegacyBackupObject();
    Object.assign(overMaxVoicevoxThreads.preferences, { voicevoxCpuThreads: 65 });
    expect(() => validateAccountBundle(overMaxVoicevoxThreads)).toThrow(/missing required/i);

    const overMaxWhisperThreads = makeLegacyBackupObject();
    Object.assign(overMaxWhisperThreads.preferences, { whisperCpuThreads: 128 });
    expect(() => validateAccountBundle(overMaxWhisperThreads)).toThrow(/missing required/i);
  });

  it("round-trips AccountPreferences including voiceInputMode, localToolsEnabled, and taskModelRouting", async () => {
    installMockBrowserStorage();

    await applyAccountPreferences({
      appLocale: "es",
      apiOnboardingDismissed: true,
      llmProvider: "local",
      openRouterModel: "openai/gpt-4o-mini",
      localBaseUrl: "http://127.0.0.1:11434/v1",
      localModel: "gemma4:e2b",
      localToolsEnabled: true,
      taskModelRouting: {
        feedback: { provider: "openrouter", model: "anthropic/claude-haiku-4.5" },
        sensei: { provider: "anthropic" },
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
        sensei: { provider: "anthropic" },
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
    await applyAccountPreferences(makeLegacyBackupObject().preferences as Parameters<typeof applyAccountPreferences>[0]);
    const afterLegacyRestore = getAccountPreferences();
    expect(afterLegacyRestore.localToolsEnabled).toBe(false);
    expect(afterLegacyRestore.taskModelRouting).toBeUndefined();
    expect(afterLegacyRestore.whisperModel).toBe("small");
    expect(afterLegacyRestore.whisperCpuThreads).toBeNull();
    expect(afterLegacyRestore.voicevoxCpuThreads).toBeNull();
  });

  it("awaits Tauri backend commands and syncs clamped CPU threads and whisperModel back to localStorage", async () => {
    installMockBrowserStorage();
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      dispatchEvent: vi.fn(),
    });

    const invokeMock = vi.mocked(invoke);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "set_voicevox_cpu_threads") {
        return { configured_cpu_threads: 4 };
      }
      if (cmd === "set_whisper_cpu_threads") {
        return { configured_cpu_threads: 6 };
      }
      if (cmd === "set_whisper_model") {
        return { selected_model_id: "small-q5_1" };
      }
      return undefined;
    });

    await applyAccountPreferences({
      appLocale: "en",
      apiOnboardingDismissed: true,
      llmProvider: "anthropic",
      openRouterModel: "anthropic/claude-sonnet-4",
      displayMode: "dark",
      ttsEngine: "voicevox",
      ttsVoiceId: "2",
      voicevoxCpuThreads: 32,
      sbv2BaseUrl: "http://localhost:5001",
      transcriptionEngine: "local",
      whisperModel: "large-v3-turbo-q5_0",
      whisperCpuThreads: 32,
    });

    expect(invokeMock).toHaveBeenCalledWith("set_voicevox_cpu_threads", {
      threads: 32,
      restartIfRunning: false,
    });
    expect(invokeMock).toHaveBeenCalledWith("set_whisper_cpu_threads", {
      threads: 32,
    });
    expect(invokeMock).toHaveBeenCalledWith("set_whisper_model", {
      modelId: "large-v3-turbo-q5_0",
      autoLoad: true,
    });

    const synced = getAccountPreferences();
    expect(synced.voicevoxCpuThreads).toBe(4);
    expect(synced.whisperCpuThreads).toBe(6);
    expect(synced.whisperModel).toBe("small-q5_1");
  });
});
