/**
 * VOICEVOX TTS engine adapter.
 * Wraps the VOICEVOX REST API (localhost:50021) behind the TTSEngine interface.
 */

import {
  clampIntonationScale,
  clampPitchScale,
  DEFAULT_INTONATION_SCALE,
  DEFAULT_PITCH_SCALE,
  type TTSEngine,
  type TTSSpeaker,
  type TTSynthesisOptions,
} from "./tts";
import { runWithFetchTimeout } from "./tts-fetch";

const VOICEVOX_BASE_URL = "http://localhost:50021";

export const VOICEVOX_METADATA_TIMEOUT_MS = 10_000;
export const VOICEVOX_SYNTHESIS_TIMEOUT_MS = 30_000;
export const VOICEVOX_WARMUP_TIMEOUT_MS = 120_000;
export const DEFAULT_VOICEVOX_SPEAKER_ID = 2;

export function parseVoicevoxSpeakerId(voiceId?: string): number {
  const trimmed = voiceId?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) {
    return DEFAULT_VOICEVOX_SPEAKER_ID;
  }
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0
    ? parsed
    : DEFAULT_VOICEVOX_SPEAKER_ID;
}

const inFlightSpeakerWarmups = new Map<number, Promise<void>>();

interface VoicevoxSpeakerInfo {
  policy?: string;
}

interface VoicevoxAudioQuery extends Record<string, unknown> {
  speedScale?: number;
  pitchScale?: number;
  intonationScale?: number;
}

async function createAudioQuery(
  text: string,
  speakerId: number,
  signal?: AbortSignal
): Promise<VoicevoxAudioQuery> {
  const params = new URLSearchParams({
    text,
    speaker: speakerId.toString(),
  });

  return runWithFetchTimeout(
    VOICEVOX_SYNTHESIS_TIMEOUT_MS,
    signal,
    "VOICEVOX audio_query",
    async (fetchSignal) => {
      const response = await fetch(
        `${VOICEVOX_BASE_URL}/audio_query?${params.toString()}`,
        { method: "POST", signal: fetchSignal }
      );

      if (!response.ok) {
        throw new Error(`VOICEVOX audio_query failed (${response.status})`);
      }

      return (await response.json()) as VoicevoxAudioQuery;
    }
  );
}

async function synthesizeFromQuery(
  query: VoicevoxAudioQuery,
  speakerId: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const params = new URLSearchParams({
    speaker: speakerId.toString(),
  });

  return runWithFetchTimeout(
    VOICEVOX_SYNTHESIS_TIMEOUT_MS,
    signal,
    "VOICEVOX synthesis",
    async (fetchSignal) => {
      const response = await fetch(
        `${VOICEVOX_BASE_URL}/synthesis?${params.toString()}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(query),
          signal: fetchSignal,
        }
      );

      if (!response.ok) {
        throw new Error(`VOICEVOX synthesis failed (${response.status})`);
      }

      return await response.arrayBuffer();
    }
  );
}

export const voicevoxEngine: TTSEngine = {
  name: "VOICEVOX",
  type: "voicevox",

  async checkStatus(): Promise<boolean> {
    try {
      return await runWithFetchTimeout(
        VOICEVOX_METADATA_TIMEOUT_MS,
        undefined,
        "VOICEVOX version check",
        async (signal) => {
          const r = await fetch(`${VOICEVOX_BASE_URL}/version`, {
            method: "GET",
            signal,
          });
          return r.ok;
        }
      );
    } catch {
      return false;
    }
  },

  async getSpeakers(): Promise<TTSSpeaker[]> {
    const raw = await runWithFetchTimeout(
      VOICEVOX_METADATA_TIMEOUT_MS,
      undefined,
      "VOICEVOX speakers",
      async (signal) => {
        const r = await fetch(`${VOICEVOX_BASE_URL}/speakers`, {
          method: "GET",
          signal,
        });
        if (!r.ok) throw new Error(`Failed to get VOICEVOX speakers (${r.status})`);

        return (await r.json()) as {
          name: string;
          speaker_uuid: string;
          styles: { name: string; id: number }[];
        }[];
      }
    );

    return raw.map((s) => ({
      name: s.name,
      id: s.speaker_uuid,
      styles: s.styles.map((st) => ({
        name: st.name,
        id: String(st.id),
      })),
    }));
  },

  async getSpeakerPolicy(speakerId: string): Promise<string | null> {
    const params = new URLSearchParams({
      speaker_uuid: speakerId,
      resource_format: "url",
    });
    const info = await runWithFetchTimeout(
      VOICEVOX_METADATA_TIMEOUT_MS,
      undefined,
      "VOICEVOX speaker_info",
      async (signal) => {
        const response = await fetch(
          `${VOICEVOX_BASE_URL}/speaker_info?${params.toString()}`,
          { method: "GET", signal }
        );

        if (!response.ok) {
          throw new Error(`Failed to get VOICEVOX speaker policy (${response.status})`);
        }

        return (await response.json()) as VoicevoxSpeakerInfo;
      }
    );
    return info.policy?.trim() || null;
  },

  async synthesize(
    text: string,
    voiceId?: string,
    options?: TTSynthesisOptions
  ): Promise<ArrayBuffer> {
    const speakerId = parseVoicevoxSpeakerId(voiceId);
    const query = await createAudioQuery(text, speakerId, options?.signal);
    if (options?.speechRate !== undefined) {
      query.speedScale = options.speechRate;
    }
    if (options?.pitchScale !== undefined) {
      const clampedPitch = clampPitchScale(options.pitchScale);
      if (clampedPitch !== DEFAULT_PITCH_SCALE) {
        query.pitchScale = clampedPitch;
      }
    }
    if (options?.intonationScale !== undefined) {
      const clampedIntonation = clampIntonationScale(options.intonationScale);
      if (clampedIntonation !== DEFAULT_INTONATION_SCALE) {
        query.intonationScale = clampedIntonation;
      }
    }
    return synthesizeFromQuery(query, speakerId, options?.signal);
  },

  async warmupVoice(voiceId: string): Promise<void> {
    const trimmed = voiceId.trim();
    if (!/^\d+$/.test(trimmed)) return;
    const speakerId = Number(trimmed);
    if (!Number.isInteger(speakerId) || speakerId < 0) return;

    const existing = inFlightSpeakerWarmups.get(speakerId);
    if (existing) return existing;

    const warmupPromise = (async () => {
      try {
        const checkParams = new URLSearchParams({ speaker: speakerId.toString() });
        const alreadyInitialized = await runWithFetchTimeout(
          VOICEVOX_METADATA_TIMEOUT_MS,
          undefined,
          "VOICEVOX is_initialized_speaker",
          async (signal) => {
            const checkRes = await fetch(
              `${VOICEVOX_BASE_URL}/is_initialized_speaker?${checkParams.toString()}`,
              { method: "GET", signal }
            );
            if (!checkRes.ok) return false;
            return (await checkRes.json()) === true;
          }
        );
        if (alreadyInitialized) {
          return;
        }

        const initParams = new URLSearchParams({
          speaker: speakerId.toString(),
          skip_reinit: "true",
        });
        await runWithFetchTimeout(
          VOICEVOX_WARMUP_TIMEOUT_MS,
          undefined,
          "VOICEVOX initialize_speaker",
          async (signal) => {
            await fetch(
              `${VOICEVOX_BASE_URL}/initialize_speaker?${initParams.toString()}`,
              { method: "POST", signal }
            );
          }
        );
      } catch {
        // Best-effort background warmup; ignore transient engine errors.
      } finally {
        inFlightSpeakerWarmups.delete(speakerId);
      }
    })();

    inFlightSpeakerWarmups.set(speakerId, warmupPromise);
    return warmupPromise;
  },
};
