import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  CLEAR_ALL_LOCAL_STORAGE_KEYS,
  clearAdditionalLocalStorageKeys,
  resetBackendCpuThreadOverrides,
} from "@/lib/clear-storage-keys";
import { installMockBrowserStorage } from "./helpers/browser-env";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async () => ({})),
}));

describe("clearAdditionalLocalStorageKeys", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("includes all 15 previously missed and feature localStorage keys", () => {
    const expectedKeys = [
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
    ];

    for (const key of expectedKeys) {
      expect(CLEAR_ALL_LOCAL_STORAGE_KEYS).toContain(key);
    }
  });

  it("removes every listed key from localStorage while leaving unrelated keys intact", () => {
    installMockBrowserStorage();

    for (const key of CLEAR_ALL_LOCAL_STORAGE_KEYS) {
      localStorage.setItem(key, "populated");
    }
    localStorage.setItem("unrelated_key", "keep");

    clearAdditionalLocalStorageKeys();

    for (const key of CLEAR_ALL_LOCAL_STORAGE_KEYS) {
      expect(localStorage.getItem(key)).toBeNull();
    }
    expect(localStorage.getItem("unrelated_key")).toBe("keep");
  });

  it("resets persisted Whisper and VOICEVOX Rust CPU thread overrides to null", async () => {
    installMockBrowserStorage();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    await resetBackendCpuThreadOverrides();

    expect(invoke).toHaveBeenCalledWith("set_whisper_cpu_threads", {
      threads: null,
    });
    expect(invoke).toHaveBeenCalledWith("set_voicevox_cpu_threads", {
      threads: null,
      restartIfRunning: false,
    });

    // Rejections from backend IPC are swallowed cleanly so Clear All Data still completes
    vi.mocked(invoke).mockRejectedValueOnce(new Error("ipc error"));
    await expect(resetBackendCpuThreadOverrides()).resolves.toBeUndefined();
  });
});
