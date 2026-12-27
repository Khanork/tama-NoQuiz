import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { WhisperModelId } from "@/types";

export const WHISPER_MODEL_IDS: readonly WhisperModelId[] = [
  "reazonspeech-k2-v2",
  "base",
  "small-q5_1",
  "small",
  "large-v3-turbo-q5_0",
] as const;

export const DEFAULT_WHISPER_MODEL_ID: WhisperModelId = "small";

const WHISPER_MODEL_KEY = "tama_whisper_model";
const WHISPER_CPU_THREADS_KEY = "tama_whisper_cpu_threads";

export function isWhisperModelId(value: unknown): value is WhisperModelId {
  return (
    typeof value === "string" &&
    (WHISPER_MODEL_IDS as readonly string[]).includes(value)
  );
}

export function getStoredWhisperModelId(): WhisperModelId {
  const stored = localStorage.getItem(WHISPER_MODEL_KEY);
  return isWhisperModelId(stored) ? stored : DEFAULT_WHISPER_MODEL_ID;
}

export function setStoredWhisperModelId(modelId: WhisperModelId): void {
  localStorage.setItem(WHISPER_MODEL_KEY, modelId);
}

export function clearStoredWhisperModelId(): void {
  localStorage.removeItem(WHISPER_MODEL_KEY);
}

/**
 * Stored manual override for local Whisper CPU threads.
 * Returns `null` for Auto (`(logical - physical - 1).clamp(min(2, physical), physical)`).
 */
export function getStoredWhisperCpuThreads(): number | null {
  const raw = localStorage.getItem(WHISPER_CPU_THREADS_KEY);
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function setStoredWhisperCpuThreads(threads: number | null): void {
  if (threads === null || !Number.isInteger(threads) || threads < 1) {
    localStorage.removeItem(WHISPER_CPU_THREADS_KEY);
  } else {
    localStorage.setItem(WHISPER_CPU_THREADS_KEY, String(threads));
  }
}

export function clearStoredWhisperCpuThreads(): void {
  localStorage.removeItem(WHISPER_CPU_THREADS_KEY);
}

export interface WhisperModelStatus {
  loaded: boolean;
  model_exists: boolean;
  model_path: string;
  model_size_bytes: number;
  is_downloading: boolean;
  selected_model_id: WhisperModelId;
  loaded_model_id: WhisperModelId | null;
  backend: string;
  vulkan_compiled: boolean;
  configured_cpu_threads: number | null;
  effective_cpu_threads: number;
  default_cpu_threads: number;
  physical_cpu_cores: number;
  logical_cpu_cores: number;
}

export interface WhisperModelInfo {
  id: WhisperModelId;
  label: string;
  filename: string;
  approx_size_mb: number;
  exists: boolean;
  size_bytes: number;
  selected: boolean;
  loaded: boolean;
}

export interface DownloadProgress {
  downloaded: number;
  total: number;
  percent: number;
  model_id?: string;
}

export interface WhisperDiagnosticEntry {
  timestamp_ms: number;
  audio_duration_ms: number;
  processing_duration_ms: number;
  thread_count: number;
  logical_processor_count: number;
  backend: string;
  language: string;
  status: "success" | "error";
  error: string | null;
}

export async function getWhisperModelStatus(): Promise<WhisperModelStatus> {
  const status = await invoke<WhisperModelStatus>("get_whisper_model_status");
  if (isWhisperModelId(status.selected_model_id)) {
    setStoredWhisperModelId(status.selected_model_id);
  }
  setStoredWhisperCpuThreads(status.configured_cpu_threads ?? null);
  return status;
}

export async function listWhisperModels(): Promise<WhisperModelInfo[]> {
  return invoke<WhisperModelInfo[]>("list_whisper_models");
}

export async function setWhisperModel(
  modelId: WhisperModelId,
  autoLoad: boolean = true
): Promise<WhisperModelStatus> {
  setStoredWhisperModelId(modelId);
  const status = await invoke<WhisperModelStatus>("set_whisper_model", {
    modelId,
    autoLoad,
  });
  window.dispatchEvent(new Event("tama-config-changed"));
  return status;
}

export async function setWhisperCpuThreads(
  threads: number | null
): Promise<WhisperModelStatus> {
  setStoredWhisperCpuThreads(threads);
  const status = await invoke<WhisperModelStatus>("set_whisper_cpu_threads", {
    threads,
  });
  setStoredWhisperCpuThreads(status.configured_cpu_threads ?? null);
  window.dispatchEvent(new Event("tama-config-changed"));
  return status;
}

export async function loadWhisperModel(
  onProgress?: (progress: DownloadProgress) => void,
  modelId?: WhisperModelId
): Promise<void> {
  let unlisten: (() => void) | undefined;

  if (onProgress) {
    unlisten = await listen<DownloadProgress>(
      "whisper-download-progress",
      (event) => {
        onProgress(event.payload);
      }
    );
  }

  try {
    await invoke("load_whisper_model", {
      modelId: modelId ?? null,
    });
    if (modelId) {
      setStoredWhisperModelId(modelId);
    }
    window.dispatchEvent(new Event("tama-config-changed"));
  } finally {
    unlisten?.();
  }
}

export async function cancelWhisperDownload(): Promise<void> {
  await invoke("cancel_whisper_download");
}

export async function deleteWhisperModel(modelId?: WhisperModelId): Promise<void> {
  await invoke("delete_whisper_model", {
    modelId: modelId ?? null,
  });
  window.dispatchEvent(new Event("tama-config-changed"));
}

export async function getWhisperDiagnostics(): Promise<WhisperDiagnosticEntry[]> {
  return invoke<WhisperDiagnosticEntry[]>("get_whisper_diagnostics");
}

export async function clearWhisperDiagnostics(): Promise<void> {
  return invoke("clear_whisper_diagnostics");
}

function float32ToBase64(pcm: Float32Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Transcribe a Float32Array of 16 kHz mono PCM audio using local Whisper.
 */
export async function transcribeAudioLocal(
  pcm: Float32Array,
  options: { language?: string; initialPrompt?: string } = {}
): Promise<string> {
  const audioBase64 = float32ToBase64(pcm);
  return invoke<string>("transcribe_audio", {
    audioBase64,
    language: options.language ?? "ja",
    initialPrompt: options.initialPrompt ?? null,
  });
}
