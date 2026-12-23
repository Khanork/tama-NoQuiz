/**
 * Style-Bert-VITS2 TTS engine adapter.
 * Wraps the SBV2 REST API behind the TTSEngine interface.
 *
 * SBV2 API:
 *   GET /models/info  → list models/speakers/styles
 *   GET /voice?text=...&model_id=X&speaker_id=Y&style=Z&language=JP → WAV
 */

import type { TTSEngine, TTSSpeaker, TTSynthesisOptions } from "./tts";
import { runWithFetchTimeout } from "./tts-fetch";

const STORAGE_KEY_SBV2_URL = "tama_sbv2_url";
const DEFAULT_SBV2_URL = "http://localhost:5001";

export const SBV2_METADATA_TIMEOUT_MS = 10_000;
export const SBV2_SYNTHESIS_TIMEOUT_MS = 30_000;

/**
 * Convert a speaking speed multiplier (e.g. 1.25 = faster, 0.8 = slower)
 * into Style-Bert-VITS2's inverse `length` scale (smaller = faster, larger = slower).
 */
export function speechRateToSbv2Length(speechRate?: number): number | undefined {
  if (speechRate === undefined || !Number.isFinite(speechRate) || speechRate <= 0) {
    return undefined;
  }
  const clampedRate = Math.min(2.0, Math.max(0.5, speechRate));
  return Math.round((1 / clampedRate) * 100) / 100;
}

/**
 * Build a direct URL to the local SBV2 server.
 * In Tauri, the webview can access localhost directly (no CORS restrictions).
 */
function directUrl(path: string): string {
  const stored =
    typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY_SBV2_URL) : null;
  const base = (stored || DEFAULT_SBV2_URL).replace(/\/+$/, "");
  return `${base}${path}`;
}

/**
 * Voice IDs are encoded as "modelId:speakerName:styleName"
 * so we can round-trip them through the generic string-based TTSEngine API.
 */
function encodeVoiceId(modelId: number, speakerName: string, styleName: string): string {
  return `${modelId}:${speakerName}:${styleName}`;
}

export function decodeVoiceId(id?: string): {
  modelId: number;
  speakerName: string;
  styleName: string;
} {
  const trimmed = id?.trim() ?? "";
  if (!trimmed) {
    return { modelId: 0, speakerName: "", styleName: "Neutral" };
  }
  const parts = trimmed.split(":");
  if (parts.length < 3 || !/^\d+$/.test(parts[0])) {
    return { modelId: 0, speakerName: "", styleName: "Neutral" };
  }
  const modelId = Number(parts[0]);
  if (!Number.isInteger(modelId) || modelId < 0) {
    return { modelId: 0, speakerName: "", styleName: "Neutral" };
  }
  const speakerName = parts[1];
  const styleName = parts.slice(2).join(":") || "Neutral";
  return { modelId, speakerName, styleName };
}

interface SBV2ModelInfo {
  [modelName: string]: {
    model_path: string;
    config_path: string;
    spk2id: Record<string, number>;
    style2id: Record<string, number>;
    id: number;
  };
}

export const sbv2Engine: TTSEngine = {
  name: "Style-Bert-VITS2",
  type: "sbv2",

  async checkStatus(): Promise<boolean> {
    try {
      return await runWithFetchTimeout(
        SBV2_METADATA_TIMEOUT_MS,
        undefined,
        "SBV2 status check",
        async (signal) => {
          const r = await fetch(directUrl("/models/info"), {
            method: "GET",
            signal,
          });
          if (!r.ok) return false;
          // Verify it's real SBV2 JSON (macOS AirPlay on port 5000 returns binary plist)
          const text = await r.text();
          JSON.parse(text);
          return true;
        }
      );
    } catch {
      return false;
    }
  },

  async getSpeakers(): Promise<TTSSpeaker[]> {
    const models = await runWithFetchTimeout(
      SBV2_METADATA_TIMEOUT_MS,
      undefined,
      "SBV2 models",
      async (signal) => {
        const r = await fetch(directUrl("/models/info"), {
          method: "GET",
          signal,
        });
        if (!r.ok) throw new Error(`Failed to get SBV2 models (${r.status})`);
        return (await r.json()) as SBV2ModelInfo;
      }
    );
    const speakers: TTSSpeaker[] = [];

    for (const [modelName, info] of Object.entries(models)) {
      const speakerEntries = Object.entries(info.spk2id);
      const styleEntries = Object.entries(info.style2id);

      for (const [spkName] of speakerEntries) {
        const styles = styleEntries.map(([styleName]) => ({
          name: styleName,
          id: encodeVoiceId(info.id, spkName, styleName),
        }));

        speakers.push({
          name: speakerEntries.length > 1 ? `${modelName} - ${spkName}` : modelName,
          id: `${info.id}:${spkName}`,
          styles,
        });
      }
    }

    return speakers;
  },

  async synthesize(
    text: string,
    voiceId?: string,
    options?: TTSynthesisOptions
  ): Promise<ArrayBuffer> {
    const { modelId, speakerName, styleName } = decodeVoiceId(voiceId);

    const params = new URLSearchParams({
      text,
      model_id: String(modelId),
      language: "JP",
      style: styleName,
    });

    if (speakerName) {
      params.set("speaker_name", speakerName);
    }

    const length = speechRateToSbv2Length(options?.speechRate);
    if (length !== undefined) {
      params.set("length", length.toFixed(2));
    }

    return runWithFetchTimeout(
      SBV2_SYNTHESIS_TIMEOUT_MS,
      options?.signal,
      "SBV2 synthesis",
      async (signal) => {
        const r = await fetch(directUrl(`/voice?${params.toString()}`), {
          method: "GET",
          signal,
        });
        if (!r.ok) {
          throw new Error(`SBV2 synthesis failed (${r.status})`);
        }

        return await r.arrayBuffer();
      }
    );
  },
};
