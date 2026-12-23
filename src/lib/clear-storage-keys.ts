import { invoke } from "@tauri-apps/api/core";
import { setWhisperCpuThreads } from "@/services/whisper-local";

/**
 * Additional `localStorage` preference/state keys cleared by "Clear All Data"
 * in Settings so no user preferences, UI state, or feature flags linger after reset.
 */
export const CLEAR_ALL_LOCAL_STORAGE_KEYS = [
  "tama_sensei_mode",
  "tama_app_locale",
  "tama_show_furigana",
  "tama_llm_provider",
  "tama_sensei_active_thread_id",
  "tama_transcription_engine",
  "tama_tts_engine",
  "tama_tts_voice_id",
  "tama_sbv2_url",
  "tama_tts_speech_rate",
  "tama_voicevox_voice_tuning",
  "tama_voice_input_mode",
  "tama.skippedUpdateVersion",
  "tama_voicevox_speaker_id",
  "tama_feedback_language",
  "tama_voice_transcript_review",
  "tama_conversation_accent_practice",
] as const;

export type ClearableLocalStorageKey = (typeof CLEAR_ALL_LOCAL_STORAGE_KEYS)[number];

export function clearAdditionalLocalStorageKeys(
  storage: Pick<Storage, "removeItem"> = localStorage
): void {
  for (const key of CLEAR_ALL_LOCAL_STORAGE_KEYS) {
    storage.removeItem(key);
  }
}

/**
 * Reset persisted Rust-side CPU thread override files for Whisper and VOICEVOX
 * back to Auto (`null`) during "Clear All Data".
 */
export async function resetBackendCpuThreadOverrides(): Promise<void> {
  const isTauriRuntime =
    typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  await Promise.all([
    setWhisperCpuThreads(null).catch(() => {}),
    isTauriRuntime
      ? invoke("set_voicevox_cpu_threads", {
          threads: null,
          restartIfRunning: false,
        }).catch(() => {})
      : Promise.resolve(),
  ]);
}
