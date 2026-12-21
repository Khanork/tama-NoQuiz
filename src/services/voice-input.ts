import { invoke } from "@tauri-apps/api/core";
import type { VoiceTranscriptReviewMode } from "@/types";

export type VoiceInputMode = "automatic" | "push-to-talk";
export type { VoiceTranscriptReviewMode };

export interface AudioInputDeviceInfo {
  name: string;
  isDefault: boolean;
  isMonitor: boolean;
}

export interface MicLevelPayload {
  rms: number;
  peak: number;
  db: number;
  clipping: boolean;
  deviceName: string;
  fellBackToDefault: boolean;
  noiseFloorDb?: number;
}

const VOICE_INPUT_MODE_KEY = "tama_voice_input_mode";
const AUDIO_INPUT_DEVICE_KEY = "tama_audio_input_device";
const VOICE_TRANSCRIPT_REVIEW_KEY = "tama_voice_transcript_review";
export const CONVERSATION_ACCENT_PRACTICE_KEY = "tama_conversation_accent_practice";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function getVoiceInputMode(): VoiceInputMode {
  return localStorage.getItem(VOICE_INPUT_MODE_KEY) === "push-to-talk"
    ? "push-to-talk"
    : "automatic";
}

export function setVoiceInputMode(mode: VoiceInputMode): void {
  localStorage.setItem(VOICE_INPUT_MODE_KEY, mode);
  window.dispatchEvent(new Event("tama-config-changed"));
}

export function getVoiceTranscriptReviewMode(): VoiceTranscriptReviewMode {
  const raw = localStorage.getItem(VOICE_TRANSCRIPT_REVIEW_KEY);
  if (raw === "off" || raw === "always" || raw === "low-confidence") {
    return raw;
  }
  return "low-confidence";
}

export function setVoiceTranscriptReviewMode(mode: VoiceTranscriptReviewMode): void {
  localStorage.setItem(VOICE_TRANSCRIPT_REVIEW_KEY, mode);
  window.dispatchEvent(new Event("tama-config-changed"));
}

export function cycleVoiceTranscriptReviewMode(
  current: VoiceTranscriptReviewMode
): VoiceTranscriptReviewMode {
  if (current === "low-confidence") return "always";
  if (current === "always") return "off";
  return "low-confidence";
}

export function getConversationAccentPractice(): boolean {
  return localStorage.getItem(CONVERSATION_ACCENT_PRACTICE_KEY) === "1";
}

export function setConversationAccentPractice(enabled: boolean): void {
  if (enabled) {
    localStorage.setItem(CONVERSATION_ACCENT_PRACTICE_KEY, "1");
  } else {
    localStorage.removeItem(CONVERSATION_ACCENT_PRACTICE_KEY);
  }
  window.dispatchEvent(new Event("tama-config-changed"));
}

export function getStoredAudioInputDevice(): string | null {
  const raw = localStorage.getItem(AUDIO_INPUT_DEVICE_KEY);
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

export function setStoredAudioInputDevice(deviceName: string | null): void {
  const trimmed = deviceName?.trim() ?? "";
  if (!trimmed) {
    localStorage.removeItem(AUDIO_INPUT_DEVICE_KEY);
  } else {
    localStorage.setItem(AUDIO_INPUT_DEVICE_KEY, trimmed);
  }
  window.dispatchEvent(new Event("tama-config-changed"));
}

export function clearStoredAudioInputDevice(): void {
  localStorage.removeItem(AUDIO_INPUT_DEVICE_KEY);
  window.dispatchEvent(new Event("tama-config-changed"));
}

export async function listAudioInputDevices(): Promise<AudioInputDeviceInfo[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<AudioInputDeviceInfo[]>("list_audio_input_devices");
}

export async function getSelectedAudioInputDevice(): Promise<string | null> {
  if (!isTauriRuntime()) {
    return getStoredAudioInputDevice();
  }
  const selected = await invoke<string | null>("get_selected_audio_input_device");
  setStoredAudioInputDevice(selected);
  return selected;
}

export async function setSelectedAudioInputDevice(
  deviceName: string | null
): Promise<string | null> {
  const normalized = deviceName?.trim() ? deviceName.trim() : null;
  setStoredAudioInputDevice(normalized);
  if (!isTauriRuntime()) {
    return normalized;
  }
  const saved = await invoke<string | null>("set_selected_audio_input_device", {
    deviceName: normalized,
  });
  setStoredAudioInputDevice(saved);
  return saved;
}

export async function startMicMonitor(
  deviceName?: string | null
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Microphone monitoring requires the desktop app");
  }
  return invoke<string>("start_mic_monitor", {
    deviceName: deviceName ?? null,
  });
}

export async function stopMicMonitor(): Promise<void> {
  if (!isTauriRuntime()) {
    return;
  }
  await invoke("stop_mic_monitor");
}
