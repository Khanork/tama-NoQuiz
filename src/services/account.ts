import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import {
  getAppLocale,
  getFeedbackLanguage,
  isApiOnboardingDismissed,
  setApiOnboardingDismissed,
  setAppLocale,
  setFeedbackLanguage,
} from "@/services/app-config";
import {
  getLLMProvider,
  getOpenRouterModel,
  setLLMProvider,
  setOpenRouterModel,
  getLocalBaseUrl,
  setLocalBaseUrl,
  getLocalModel,
  setLocalModel,
  isLocalToolsEnabled,
  setLocalToolsEnabled,
  getTaskModelRouting,
  setTaskModelRouting,
} from "@/services/claude";
import {
  getReasoningPreference,
  isAutomaticModelRecoveryEnabled,
  setAutomaticModelRecoveryEnabled,
  setReasoningPreference,
} from "@/services/model-compatibility";
import {
  getDisplayMode,
  getFontScale,
  MAX_FONT_SCALE,
  MIN_FONT_SCALE,
  setDisplayMode,
  setFontScale,
} from "@/services/display";
import { emitConfigChanged, emitDataChanged } from "@/services/app-events";
import {
  getCustomScenarios,
  getFlashcardReviewSessions,
  getOngoingChats,
  getSenseiThreads,
  getSessions,
  getShadowScripts,
  getStudyPlans,
  getUserProfile,
  getVocabulary,
  replaceAccountBundle,
} from "@/services/storage";
import {
  clearStoredVoiceId,
  clearStoredVoicevoxCpuThreads,
  getSBV2BaseUrl,
  getStoredEngineType,
  getStoredSpeechRate,
  getStoredVoiceId,
  getStoredVoiceTuningMap,
  getStoredVoicevoxCpuThreads,
  replaceStoredVoiceTuningMap,
  sanitizeVoiceTuningMap,
  setSBV2BaseUrl,
  setStoredEngineType,
  setStoredSpeechRate,
  setStoredVoiceId,
  setStoredVoicevoxCpuThreads,
} from "@/services/tts";
import { getTranscriptionEngine, setTranscriptionEngine } from "@/services/transcription";
import {
  clearStoredWhisperCpuThreads,
  DEFAULT_WHISPER_MODEL_ID,
  getStoredWhisperCpuThreads,
  getStoredWhisperModelId,
  isWhisperModelId,
  setStoredWhisperCpuThreads,
  setStoredWhisperModelId,
  setWhisperCpuThreads,
  setWhisperModel,
} from "@/services/whisper-local";
import {
  clearStoredAudioInputDevice,
  getConversationAccentPractice,
  getStoredAudioInputDevice,
  getVoiceInputMode,
  getVoiceTranscriptReviewMode,
  setConversationAccentPractice,
  setSelectedAudioInputDevice,
  setVoiceInputMode,
  setVoiceTranscriptReviewMode,
} from "@/services/voice-input";
import type {
  AccountBundleV1,
  AccountPreferences,
  FlashcardReviewSession,
  Message,
  OngoingChat,
  Scenario,
  SenseiThread,
  Session,
  ShadowScript,
  StudyPlan,
  UserProfile,
  VocabItem,
} from "@/types";
import { getActiveSenseiThreadId, setActiveSenseiThreadId } from "@/services/sensei";

export const ACCOUNT_BUNDLE_SCHEMA_VERSION = 1;
export const MAX_CPU_THREADS = 64;

function clampCpuThreads(threads: number | null | undefined): number | null {
  if (threads === null || threads === undefined) return null;
  if (!Number.isFinite(threads) || threads < 1) return null;
  return Math.min(Math.max(Math.trunc(threads), 1), MAX_CPU_THREADS);
}

function downloadTextFile(filename: string, text: string): void {
  const blob = new Blob([text], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isString);
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    (value.role === "user" || value.role === "assistant") &&
    isString(value.content) &&
    isString(value.timestamp) &&
    // Accept legacy message actions (e.g. old Sensei open_quiz links) without error.
    (value.action === undefined || isRecord(value.action))
  );
}

function isScenario(value: unknown): value is Scenario {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.title) &&
    isString(value.title_ja) &&
    isString(value.description) &&
    isString(value.setting) &&
    isString(value.character_role) &&
    isStringArray(value.objectives) &&
    (value.custom_prompt === undefined || isString(value.custom_prompt))
  );
}

function isVocabItem(value: unknown): value is VocabItem {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.word) &&
    isString(value.reading) &&
    isString(value.meaning) &&
    isString(value.example) &&
    isString(value.source_session) &&
    isNumber(value.interval) &&
    isNumber(value.ease_factor) &&
    isString(value.next_review) &&
    isNumber(value.times_seen_in_conversation) &&
    isNumber(value.times_reviewed) &&
    (value.repetitions === undefined || isNumber(value.repetitions))
  );
}

function isSession(value: unknown): value is Session {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.date) &&
    isScenario(value.scenario) &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessage) &&
    isNumber(value.duration_seconds) &&
    (value.feedback === null || value.feedback === undefined || isRecord(value.feedback)) &&
    (value.run_mode === undefined ||
      value.run_mode === "conversation" ||
      value.run_mode === "shadow")
  );
}

function isFlashcardReviewSession(value: unknown): value is FlashcardReviewSession {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.date) &&
    isNumber(value.duration_seconds) &&
    Array.isArray(value.results) &&
    value.results.every((result) =>
      isRecord(result) &&
      isString(result.word) &&
      (result.rating === "again" ||
        result.rating === "hard" ||
        result.rating === "good" ||
        result.rating === "easy")
    )
  );
}

function isShadowScript(value: unknown): value is ShadowScript {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.scenarioId) &&
    isString(value.generatedAt) &&
    Array.isArray(value.turns) &&
    value.turns.every((turn) =>
      isRecord(turn) &&
      (turn.speaker === "assistant" || turn.speaker === "user") &&
      isString(turn.text) &&
      (turn.reading === undefined || isString(turn.reading)) &&
      (turn.speakerLabel === undefined || isString(turn.speakerLabel)) &&
      (turn.cue === undefined || isString(turn.cue))
    ) &&
    isStringArray(value.focusPhrases)
  );
}

function isStudyPlan(value: unknown): value is StudyPlan {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.date) &&
    isString(value.generatedAt) &&
    isString(value.focusSummary) &&
    isString(value.reasoningSummary) &&
    Array.isArray(value.tasks) &&
    value.tasks.every((task) => {
      if (!isRecord(task) || !isRecord(task.target)) return false;
      const validTarget =
        task.target.screen === "flashcards" ||
        (task.target.screen === "scenario" && isString(task.target.scenarioId)) ||
        (task.target.screen === "sensei" &&
          (task.target.prompt === undefined || isString(task.target.prompt)));
      return (
        isString(task.id) &&
        (task.kind === "flashcards" || task.kind === "scenario" || task.kind === "sensei") &&
        isString(task.title) &&
        isString(task.description) &&
        isString(task.ctaLabel) &&
        validTarget &&
        (task.completedAt === undefined || isString(task.completedAt))
      );
    }) &&
    isRecord(value.sourceSignals)
  );
}

function isOngoingChat(value: unknown): value is OngoingChat {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    isString(value.name) &&
    isString(value.persona) &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessage) &&
    isString(value.summary) &&
    isString(value.createdAt) &&
    isString(value.lastActiveAt) &&
    isNumber(value.totalMessages) &&
    isNumber(value.lastFeedbackAtTotal)
  );
}

function isUserProfile(value: unknown): value is UserProfile {
  if (!isRecord(value)) return false;
  return (
    (value.jlpt_level === "N5" ||
      value.jlpt_level === "N4" ||
      value.jlpt_level === "N3" ||
      value.jlpt_level === "N2" ||
      value.jlpt_level === "N1") &&
    typeof value.auto_adjust_level === "boolean" &&
    (value.estimated_level === "beginner" ||
      value.estimated_level === "intermediate" ||
      value.estimated_level === "advanced") &&
    (value.response_length === "short" ||
      value.response_length === "natural" ||
      value.response_length === "long") &&
    typeof value.include_flashcard_vocab_in_conversations === "boolean" &&
    (value.name === undefined || isString(value.name)) &&
    (value.age === undefined || isNumber(value.age)) &&
    (value.aboutYou === undefined || isString(value.aboutYou)) &&
    isStringArray(value.interests) &&
    isStringArray(value.topics_covered) &&
    isStringArray(value.recent_struggles) &&
    isNumber(value.total_sessions) &&
    (value.voicevox_speaker_id === undefined || isNumber(value.voicevox_speaker_id)) &&
    (value.voicevox_speaker_name === undefined || isString(value.voicevox_speaker_name))
  );
}

function isSenseiThread(value: unknown): value is SenseiThread {
  if (!isRecord(value)) return false;
  return (
    isString(value.id) &&
    Array.isArray(value.messages) &&
    value.messages.every(isMessage) &&
    isString(value.summary) &&
    isString(value.createdAt) &&
    isString(value.lastActiveAt) &&
    isNumber(value.totalMessages)
  );
}

function isTaskModelRouting(value: unknown): boolean {
  if (!isRecord(value)) return false;
  // Keep "quiz" accepted here solely so legacy backup files restore cleanly;
  // setTaskModelRouting() strips unsupported task keys when applying preferences.
  const allowedTasks = new Set(["chat", "feedback", "quiz", "sensei"]);
  const allowedProviders = new Set(["anthropic", "openrouter", "local"]);
  for (const [task, entry] of Object.entries(value)) {
    if (!allowedTasks.has(task)) return false;
    if (entry === undefined) continue;
    if (!isRecord(entry)) return false;
    if (!isString(entry.provider) || !allowedProviders.has(entry.provider)) return false;
    if (entry.model !== undefined && !isString(entry.model)) return false;
  }
  return true;
}

function isAccountPreferences(value: unknown): value is AccountPreferences {
  if (!isRecord(value)) return false;
  return (
    (value.appLocale === "en" || value.appLocale === "es") &&
    typeof value.apiOnboardingDismissed === "boolean" &&
    (value.llmProvider === "anthropic" ||
      value.llmProvider === "openrouter" ||
      value.llmProvider === "local") &&
    isString(value.openRouterModel) &&
    (value.localBaseUrl === undefined || isString(value.localBaseUrl)) &&
    (value.localModel === undefined || isString(value.localModel)) &&
    (value.localToolsEnabled === undefined || typeof value.localToolsEnabled === "boolean") &&
    (value.taskModelRouting === undefined || isTaskModelRouting(value.taskModelRouting)) &&
    (value.reasoningPreference === undefined ||
      value.reasoningPreference === "auto" ||
      value.reasoningPreference === "none" ||
      value.reasoningPreference === "minimal" ||
      value.reasoningPreference === "low" ||
      value.reasoningPreference === "medium" ||
      value.reasoningPreference === "high" ||
      value.reasoningPreference === "max") &&
    (value.automaticModelRecovery === undefined ||
      typeof value.automaticModelRecovery === "boolean") &&
    (value.displayMode === "light" || value.displayMode === "dark" || value.displayMode === "system") &&
    (value.fontScale === undefined || isNumber(value.fontScale)) &&
    (value.ttsEngine === "voicevox" || value.ttsEngine === "sbv2") &&
    (value.ttsVoiceId === null || isString(value.ttsVoiceId)) &&
    (value.ttsSpeechRate === undefined || isNumber(value.ttsSpeechRate)) &&
    (value.voicevoxCpuThreads === undefined ||
      value.voicevoxCpuThreads === null ||
      (isNumber(value.voicevoxCpuThreads) &&
        Number.isInteger(value.voicevoxCpuThreads) &&
        value.voicevoxCpuThreads >= 1 &&
        value.voicevoxCpuThreads <= MAX_CPU_THREADS)) &&
    isString(value.sbv2BaseUrl) &&
    (value.voicevoxVoiceTuning === undefined || isRecord(value.voicevoxVoiceTuning)) &&
    (value.transcriptionEngine === "local" || value.transcriptionEngine === "openai") &&
    (value.whisperModel === undefined || isWhisperModelId(value.whisperModel)) &&
    (value.whisperCpuThreads === undefined ||
      value.whisperCpuThreads === null ||
      (isNumber(value.whisperCpuThreads) &&
        Number.isInteger(value.whisperCpuThreads) &&
        value.whisperCpuThreads >= 1 &&
        value.whisperCpuThreads <= MAX_CPU_THREADS)) &&
    (value.voiceInputMode === undefined ||
      value.voiceInputMode === "automatic" ||
      value.voiceInputMode === "push-to-talk") &&
    (value.voiceTranscriptReview === undefined ||
      value.voiceTranscriptReview === "off" ||
      value.voiceTranscriptReview === "low-confidence" ||
      value.voiceTranscriptReview === "always") &&
    (value.conversationAccentPractice === undefined ||
      typeof value.conversationAccentPractice === "boolean") &&
    (value.feedbackLanguage === undefined ||
      value.feedbackLanguage === "auto" ||
      value.feedbackLanguage === "en" ||
      value.feedbackLanguage === "es" ||
      value.feedbackLanguage === "vi") &&
    (value.audioInputDevice === undefined ||
      value.audioInputDevice === null ||
      isString(value.audioInputDevice))
  );
}

export function validateAccountBundle(value: unknown): AccountBundleV1 {
  if (!isRecord(value)) {
    throw new Error("Backup file does not contain a valid account object.");
  }

  if (value.schemaVersion !== ACCOUNT_BUNDLE_SCHEMA_VERSION) {
    throw new Error("This backup file version is not supported by the current app.");
  }

  if (
    !isString(value.exportedAt) ||
    !isString(value.appVersion) ||
    !isUserProfile(value.profile) ||
    !Array.isArray(value.sessions) ||
    !value.sessions.every(isSession) ||
    !Array.isArray(value.vocabulary) ||
    !value.vocabulary.every(isVocabItem) ||
    !Array.isArray(value.ongoingChats) ||
    !value.ongoingChats.every(isOngoingChat) ||
    !Array.isArray(value.customScenarios) ||
    !value.customScenarios.every(isScenario) ||
    // Legacy backups may contain a quizzes array; tolerate and ignore it on restore.
    (value.quizzes !== undefined && !Array.isArray(value.quizzes)) ||
    !isAccountPreferences(value.preferences) ||
    (value.sensei !== undefined && !isSenseiThread(value.sensei)) ||
    (value.senseiThreads !== undefined &&
      (!Array.isArray(value.senseiThreads) || !value.senseiThreads.every(isSenseiThread))) ||
    (value.activeSenseiThreadId !== undefined &&
      value.activeSenseiThreadId !== null &&
      !isString(value.activeSenseiThreadId)) ||
    (value.flashcardReviewSessions !== undefined &&
      (!Array.isArray(value.flashcardReviewSessions) ||
        !value.flashcardReviewSessions.every(isFlashcardReviewSession))) ||
    (value.studyPlans !== undefined &&
      (!Array.isArray(value.studyPlans) || !value.studyPlans.every(isStudyPlan))) ||
    (value.shadowScripts !== undefined &&
      (!Array.isArray(value.shadowScripts) || !value.shadowScripts.every(isShadowScript)))
  ) {
    throw new Error("Backup file is missing required Tama account fields.");
  }

  const validated = value as unknown as AccountBundleV1;
  const { quizzes: _legacyQuizzes, ...withoutLegacyQuizzes } = validated;
  void _legacyQuizzes;

  const rawRouting = withoutLegacyQuizzes.preferences.taskModelRouting as
    | Record<string, unknown>
    | undefined;
  let cleanedPreferences = withoutLegacyQuizzes.preferences;
  if (rawRouting && "quiz" in rawRouting) {
    const { quiz: _legacyQuizRouting, ...activeRouting } = rawRouting;
    void _legacyQuizRouting;
    const { taskModelRouting: _oldRouting, ...restPrefs } = withoutLegacyQuizzes.preferences;
    void _oldRouting;
    cleanedPreferences =
      Object.keys(activeRouting).length > 0
        ? {
            ...restPrefs,
            taskModelRouting: activeRouting as AccountPreferences["taskModelRouting"],
          }
        : restPrefs;
  }

  if (cleanedPreferences.voicevoxVoiceTuning !== undefined) {
    const sanitizedTuning = sanitizeVoiceTuningMap(cleanedPreferences.voicevoxVoiceTuning);
    const { voicevoxVoiceTuning: _oldTuning, ...restPrefs } = cleanedPreferences;
    void _oldTuning;
    cleanedPreferences =
      Object.keys(sanitizedTuning).length > 0
        ? { ...restPrefs, voicevoxVoiceTuning: sanitizedTuning }
        : restPrefs;
  }

  if (cleanedPreferences.fontScale !== undefined) {
    cleanedPreferences = {
      ...cleanedPreferences,
      fontScale: Math.min(
        MAX_FONT_SCALE,
        Math.max(MIN_FONT_SCALE, cleanedPreferences.fontScale)
      ),
    };
  }

  return {
    ...withoutLegacyQuizzes,
    preferences: cleanedPreferences,
  };
}

export function getAccountPreferences(): AccountPreferences {
  const voiceTuning = getStoredVoiceTuningMap();
  return {
    appLocale: getAppLocale(),
    apiOnboardingDismissed: isApiOnboardingDismissed(),
    llmProvider: getLLMProvider(),
    openRouterModel: getOpenRouterModel(),
    localBaseUrl: getLocalBaseUrl(),
    localModel: getLocalModel(),
    localToolsEnabled: isLocalToolsEnabled(),
    ...(Object.keys(getTaskModelRouting()).length > 0
      ? { taskModelRouting: getTaskModelRouting() }
      : {}),
    reasoningPreference: getReasoningPreference(),
    automaticModelRecovery: isAutomaticModelRecoveryEnabled(),
    displayMode: getDisplayMode(),
    fontScale: getFontScale(),
    ttsEngine: getStoredEngineType(),
    ttsVoiceId: getStoredVoiceId(),
    ttsSpeechRate: getStoredSpeechRate(),
    ...(Object.keys(voiceTuning).length > 0 ? { voicevoxVoiceTuning: voiceTuning } : {}),
    voicevoxCpuThreads: getStoredVoicevoxCpuThreads(),
    sbv2BaseUrl: getSBV2BaseUrl(),
    transcriptionEngine: getTranscriptionEngine(),
    whisperModel: getStoredWhisperModelId(),
    whisperCpuThreads: getStoredWhisperCpuThreads(),
    voiceInputMode: getVoiceInputMode(),
    voiceTranscriptReview: getVoiceTranscriptReviewMode(),
    conversationAccentPractice: getConversationAccentPractice(),
    feedbackLanguage: getFeedbackLanguage(),
    audioInputDevice: getStoredAudioInputDevice(),
  };
}

export async function applyAccountPreferences(preferences: AccountPreferences): Promise<void> {
  setAppLocale(preferences.appLocale);
  setApiOnboardingDismissed(preferences.apiOnboardingDismissed);
  setLLMProvider(preferences.llmProvider);
  setOpenRouterModel(preferences.openRouterModel);
  if (preferences.localBaseUrl) setLocalBaseUrl(preferences.localBaseUrl);
  if (preferences.localModel) setLocalModel(preferences.localModel);
  setLocalToolsEnabled(preferences.localToolsEnabled ?? false);
  setTaskModelRouting(preferences.taskModelRouting ?? {});
  setReasoningPreference(preferences.reasoningPreference ?? "auto");
  setAutomaticModelRecoveryEnabled(preferences.automaticModelRecovery ?? true);
  setDisplayMode(preferences.displayMode);
  if (preferences.fontScale !== undefined) {
    setFontScale(preferences.fontScale);
  }
  setStoredEngineType(preferences.ttsEngine);
  if (preferences.ttsSpeechRate !== undefined) {
    setStoredSpeechRate(preferences.ttsSpeechRate);
  }
  if (preferences.voicevoxVoiceTuning !== undefined) {
    replaceStoredVoiceTuningMap(preferences.voicevoxVoiceTuning);
  }

  if (preferences.ttsVoiceId) {
    setStoredVoiceId(preferences.ttsVoiceId);
  } else {
    clearStoredVoiceId();
  }

  const isTauriRuntime = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  const targetVoicevoxThreads = clampCpuThreads(preferences.voicevoxCpuThreads);
  if (targetVoicevoxThreads === null) {
    clearStoredVoicevoxCpuThreads();
  } else {
    setStoredVoicevoxCpuThreads(targetVoicevoxThreads);
  }

  setSBV2BaseUrl(preferences.sbv2BaseUrl);
  setTranscriptionEngine(preferences.transcriptionEngine);

  const targetWhisperModel = preferences.whisperModel ?? DEFAULT_WHISPER_MODEL_ID;
  setStoredWhisperModelId(targetWhisperModel);

  const targetWhisperThreads = clampCpuThreads(preferences.whisperCpuThreads);
  if (targetWhisperThreads === null) {
    clearStoredWhisperCpuThreads();
  } else {
    setStoredWhisperCpuThreads(targetWhisperThreads);
  }

  if (preferences.voiceInputMode !== undefined) {
    setVoiceInputMode(preferences.voiceInputMode);
  }
  if (preferences.voiceTranscriptReview !== undefined) {
    setVoiceTranscriptReviewMode(preferences.voiceTranscriptReview);
  }
  if (preferences.conversationAccentPractice !== undefined) {
    setConversationAccentPractice(preferences.conversationAccentPractice);
  }
  if (preferences.feedbackLanguage !== undefined) {
    setFeedbackLanguage(preferences.feedbackLanguage);
  }

  const backendTasks: Promise<unknown>[] = [];

  if (isTauriRuntime) {
    backendTasks.push(
      invoke<{ configured_cpu_threads?: number | null }>("set_voicevox_cpu_threads", {
        threads: targetVoicevoxThreads,
        restartIfRunning: false,
      })
        .then((status) => {
          const synced = clampCpuThreads(status?.configured_cpu_threads);
          if (synced === null) {
            clearStoredVoicevoxCpuThreads();
          } else {
            setStoredVoicevoxCpuThreads(synced);
          }
        })
        .catch(() => {})
    );

    backendTasks.push(
      setWhisperModel(targetWhisperModel, true)
        .then((status) => {
          if (status?.selected_model_id && isWhisperModelId(status.selected_model_id)) {
            setStoredWhisperModelId(status.selected_model_id);
          }
        })
        .catch(() => {})
    );

    backendTasks.push(
      setWhisperCpuThreads(targetWhisperThreads)
        .then((status) => {
          const synced = clampCpuThreads(status?.configured_cpu_threads);
          if (synced === null) {
            clearStoredWhisperCpuThreads();
          } else {
            setStoredWhisperCpuThreads(synced);
          }
        })
        .catch(() => {})
    );
  }

  if (preferences.audioInputDevice !== undefined) {
    if (preferences.audioInputDevice) {
      backendTasks.push(
        setSelectedAudioInputDevice(preferences.audioInputDevice).catch(() => {})
      );
    } else {
      clearStoredAudioInputDevice();
      backendTasks.push(setSelectedAudioInputDevice(null).catch(() => {}));
    }
  }

  if (backendTasks.length > 0) {
    await Promise.all(backendTasks);
  }
}

export async function buildAccountBundle(): Promise<AccountBundleV1> {
  const [
    profile,
    sessions,
    vocabulary,
    ongoingChats,
    customScenarios,
    senseiThreads,
    flashcardReviewSessions,
    studyPlans,
    shadowScripts,
  ] = await Promise.all([
    getUserProfile(),
    getSessions(),
    getVocabulary(),
    getOngoingChats(),
    getCustomScenarios(),
    getSenseiThreads(),
    getFlashcardReviewSessions(),
    getStudyPlans(),
    getShadowScripts(),
  ]);

  let appVersion = "unknown";
  try {
    appVersion = await getVersion();
  } catch {
    // keep fallback for environments where Tauri app metadata is unavailable
  }

  return {
    schemaVersion: ACCOUNT_BUNDLE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion,
    profile,
    sessions,
    vocabulary,
    ongoingChats,
    customScenarios,
    preferences: getAccountPreferences(),
    ...(senseiThreads.length > 0 ? { senseiThreads } : {}),
    activeSenseiThreadId: getActiveSenseiThreadId(),
    flashcardReviewSessions,
    studyPlans,
    shadowScripts,
  };
}

export async function exportAccountBackup(): Promise<void> {
  const bundle = await buildAccountBundle();
  const exportedAt = bundle.exportedAt.slice(0, 10);
  downloadTextFile(
    `tama-account-${exportedAt}.json`,
    JSON.stringify(bundle, null, 2)
  );
}

export async function restoreAccountBackupFromText(text: string): Promise<AccountBundleV1> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Backup file is not valid JSON.");
  }

  const bundle = validateAccountBundle(parsed);
  await replaceAccountBundle(bundle);
  setActiveSenseiThreadId(bundle.activeSenseiThreadId ?? bundle.sensei?.id ?? bundle.senseiThreads?.[0]?.id ?? null);
  await applyAccountPreferences(bundle.preferences);
  emitConfigChanged();
  emitDataChanged("account-restore");
  return bundle;
}
