import { invoke } from "@tauri-apps/api/core";

export type VoiceDebugMode = "off" | "ring5" | "sample30";

export interface VoiceDebugSample {
  id: string;
  createdAtMs: number;
  durationMs: number;
  rms: number;
  peak: number;
  db: number;
  clipping: boolean;
  source: string;
  modelId: string | null;
  transcript: string;
  expectedText: string;
  wavFilename: string;
}

export interface VoiceDebugStatus {
  mode: VoiceDebugMode;
  maxSamples: number;
  sampleCount: number;
  isRecordingSample: boolean;
  tempDirPath: string | null;
  samples: VoiceDebugSample[];
}

export const EMPTY_VOICE_DEBUG_STATUS: VoiceDebugStatus = {
  mode: "off",
  maxSamples: 0,
  sampleCount: 0,
  isRecordingSample: false,
  tempDirPath: null,
  samples: [],
};

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function base64WavToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const buffer = new ArrayBuffer(binary.length);
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function formatDebugDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return "0.0s";
  }
  return `${(durationMs / 1000).toFixed(1)}s`;
}

export async function getVoiceDebugStatus(): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return EMPTY_VOICE_DEBUG_STATUS;
  }
  return invoke<VoiceDebugStatus>("get_voice_debug_status");
}

export async function setVoiceDebugMode(
  mode: VoiceDebugMode
): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return { ...EMPTY_VOICE_DEBUG_STATUS, mode };
  }
  return invoke<VoiceDebugStatus>("set_voice_debug_mode", { mode });
}

export async function updateVoiceDebugExpectedText(
  id: string,
  expectedText: string
): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return EMPTY_VOICE_DEBUG_STATUS;
  }
  return invoke<VoiceDebugStatus>("update_voice_debug_expected_text", {
    id,
    expectedText,
  });
}

export async function readVoiceDebugSampleWavBase64(id: string): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Audio playback requires the desktop app");
  }
  return invoke<string>("read_voice_debug_sample_wav_base64", { id });
}

export async function deleteVoiceDebugSample(
  id: string
): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return EMPTY_VOICE_DEBUG_STATUS;
  }
  return invoke<VoiceDebugStatus>("delete_voice_debug_sample", { id });
}

export async function clearVoiceDebugSamples(): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return EMPTY_VOICE_DEBUG_STATUS;
  }
  return invoke<VoiceDebugStatus>("clear_voice_debug_samples");
}

export async function startDebugSampleRecording(): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    throw new Error("Sample recording requires the desktop app");
  }
  return invoke<VoiceDebugStatus>("start_debug_sample_recording");
}

export async function stopDebugSampleRecording(
  expectedText?: string
): Promise<VoiceDebugStatus> {
  if (!isTauriRuntime()) {
    return EMPTY_VOICE_DEBUG_STATUS;
  }
  return invoke<VoiceDebugStatus>("stop_debug_sample_recording", {
    expectedText: expectedText?.trim() ? expectedText.trim() : null,
  });
}
