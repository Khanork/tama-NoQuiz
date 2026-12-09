import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampSpeechRate,
  clearStoredVoiceId,
  DEFAULT_SPEECH_RATE,
  DEFAULT_VOICEVOX_SPEAKER_NAME,
  DEFAULT_VOICEVOX_STYLE_NAME,
  getEnglishVoiceDisplayName,
  getStoredEngineType,
  getStoredSpeechRate,
  getStoredVoiceId,
  initializeTTS,
  registerEngine,
  setStoredEngineType,
  setStoredSpeechRate,
  setStoredVoiceId,
  stripJapaneseReadingAnnotations,
  type TTSEngine,
} from "@/services/tts";
import { voicevoxEngine } from "@/services/tts-voicevox";
import { installMockBrowserStorage } from "./helpers/browser-env";

describe("tts.ts", () => {
  afterEach(() => {
    registerEngine(voicevoxEngine);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("strips inline Japanese reading annotations while preserving normal parentheses", () => {
    expect(stripJapaneseReadingAnnotations("毎日散歩（さんぽ）します。")).toBe("毎日散歩します。");
    expect(stripJapaneseReadingAnnotations("東京(とうきょう)へ行きます")).toBe("東京へ行きます");
    expect(stripJapaneseReadingAnnotations("コーヒー (hot) をください")).toBe(
      "コーヒー (hot) をください"
    );
  });

  it("clamps and rounds speech rate safely", () => {
    expect(clampSpeechRate(0.1)).toBe(0.5);
    expect(clampSpeechRate(3.5)).toBe(2);
    expect(clampSpeechRate(1.24)).toBe(1.2);
    expect(clampSpeechRate(Number.NaN)).toBe(DEFAULT_SPEECH_RATE);
  });

  it("translates known VOICEVOX speaker and style names to English", () => {
    expect(getEnglishVoiceDisplayName("ずんだもん (あまあま)")).toBe("Zundamon (Sweet)");
    expect(getEnglishVoiceDisplayName("琴詠ニア (ノーマル)")).toBe("Kotoyomi Nia (Normal)");
    expect(getEnglishVoiceDisplayName("CustomVoice")).toBe("CustomVoice");
  });

  it("persists TTS preferences and selects default VOICEVOX voice on first init", async () => {
    installMockBrowserStorage();

    expect(getStoredEngineType()).toBe("voicevox");
    expect(getStoredSpeechRate()).toBe(DEFAULT_SPEECH_RATE);
    expect(getStoredVoiceId()).toBeNull();

    setStoredSpeechRate(1.3);
    setStoredEngineType("sbv2");
    setStoredVoiceId("42");
    expect(getStoredSpeechRate()).toBe(1.3);
    expect(getStoredEngineType()).toBe("sbv2");
    expect(getStoredVoiceId()).toBe("42");

    clearStoredVoiceId();
    expect(getStoredVoiceId()).toBeNull();

    const mockVoicevox: TTSEngine = {
      name: "VOICEVOX",
      type: "voicevox",
      checkStatus: async () => true,
      getSpeakers: async () => [
        {
          name: "ずんだもん",
          id: "spk-zunda",
          styles: [{ name: "ノーマル", id: "3" }],
        },
        {
          name: DEFAULT_VOICEVOX_SPEAKER_NAME,
          id: "spk-nia",
          styles: [{ name: DEFAULT_VOICEVOX_STYLE_NAME, id: "74" }],
        },
      ],
      synthesize: async () => new ArrayBuffer(0),
    };

    registerEngine(mockVoicevox);
    const init = await initializeTTS("voicevox");
    expect(init).toEqual({
      available: true,
      speakerId: "74",
      speakerName: `${DEFAULT_VOICEVOX_SPEAKER_NAME} (${DEFAULT_VOICEVOX_STYLE_NAME})`,
    });
    expect(getStoredVoiceId()).toBe("74");
  });
});
