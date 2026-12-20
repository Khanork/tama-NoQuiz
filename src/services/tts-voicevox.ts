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

const VOICEVOX_BASE_URL = "http://localhost:50021";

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

  const response = await fetch(
    `${VOICEVOX_BASE_URL}/audio_query?${params.toString()}`,
    { method: "POST", signal }
  );

  if (!response.ok) {
    throw new Error(`VOICEVOX audio_query failed (${response.status})`);
  }

  return response.json() as Promise<VoicevoxAudioQuery>;
}

async function synthesizeFromQuery(
  query: VoicevoxAudioQuery,
  speakerId: number,
  signal?: AbortSignal
): Promise<ArrayBuffer> {
  const params = new URLSearchParams({
    speaker: speakerId.toString(),
  });

  const response = await fetch(
    `${VOICEVOX_BASE_URL}/synthesis?${params.toString()}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
      signal,
    }
  );

  if (!response.ok) {
    throw new Error(`VOICEVOX synthesis failed (${response.status})`);
  }

  return response.arrayBuffer();
}

export const voicevoxEngine: TTSEngine = {
  name: "VOICEVOX",
  type: "voicevox",

  async checkStatus(): Promise<boolean> {
    try {
      const r = await fetch(`${VOICEVOX_BASE_URL}/version`, { method: "GET" });
      return r.ok;
    } catch {
      return false;
    }
  },

  async getSpeakers(): Promise<TTSSpeaker[]> {
    const r = await fetch(`${VOICEVOX_BASE_URL}/speakers`, { method: "GET" });
    if (!r.ok) throw new Error(`Failed to get VOICEVOX speakers (${r.status})`);

    const raw: { name: string; speaker_uuid: string; styles: { name: string; id: number }[] }[] =
      await r.json();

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
    const response = await fetch(
      `${VOICEVOX_BASE_URL}/speaker_info?${params.toString()}`,
      { method: "GET" }
    );

    if (!response.ok) {
      throw new Error(`Failed to get VOICEVOX speaker policy (${response.status})`);
    }

    const info: VoicevoxSpeakerInfo = await response.json();
    return info.policy?.trim() || null;
  },

  async synthesize(
    text: string,
    voiceId?: string,
    options?: TTSynthesisOptions
  ): Promise<ArrayBuffer> {
    const speakerId = voiceId ? parseInt(voiceId, 10) : 2;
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
    const speakerId = parseInt(voiceId, 10);
    if (!Number.isInteger(speakerId) || speakerId < 0) return;

    const existing = inFlightSpeakerWarmups.get(speakerId);
    if (existing) return existing;

    const warmupPromise = (async () => {
      try {
        const checkParams = new URLSearchParams({ speaker: speakerId.toString() });
        const checkRes = await fetch(
          `${VOICEVOX_BASE_URL}/is_initialized_speaker?${checkParams.toString()}`,
          { method: "GET" }
        );
        if (checkRes.ok) {
          const initialized = (await checkRes.json()) as unknown;
          if (initialized === true) {
            return;
          }
        }

        const initParams = new URLSearchParams({
          speaker: speakerId.toString(),
          skip_reinit: "true",
        });
        await fetch(
          `${VOICEVOX_BASE_URL}/initialize_speaker?${initParams.toString()}`,
          { method: "POST" }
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
