export const MIC_QUIET_RMS_THRESHOLD = 0.006;
export const MIC_CLIPPING_PEAK_THRESHOLD = 0.98;
export const MIC_QUIET_GRACE_MS = 2500;
export const MIC_METER_MIN_DB = -55;
export const MIC_METER_MAX_DB = 0;

export type MicLevelHealth = "idle" | "too-quiet" | "good" | "clipping";

export interface MicLevelClassificationInput {
  rms: number;
  peak: number;
  recentMaxRms: number;
  recentPeak: number;
  elapsedMs: number;
}

/**
 * Convert a linear RMS amplitude [0..1] to a perceptual 0..100 meter percentage
 * mapped logarithmically across [-55 dB, 0 dB] so normal conversational speech
 * fills the VU meter smoothly.
 */
export function rmsToMeterPercent(rms: number): number {
  if (!Number.isFinite(rms) || rms <= 0) {
    return 0;
  }
  const db = 20 * Math.log10(Math.max(rms, 1e-6));
  const clamped = Math.min(MIC_METER_MAX_DB, Math.max(MIC_METER_MIN_DB, db));
  const ratio = (clamped - MIC_METER_MIN_DB) / (MIC_METER_MAX_DB - MIC_METER_MIN_DB);
  return Math.round(ratio * 100);
}

/**
 * Classify microphone input health from instantaneous and short-window peaks.
 * Waits `MIC_QUIET_GRACE_MS` before flagging "too-quiet" so users have a moment
 * to begin speaking after starting the mic test.
 */
export function classifyMicLevel({
  rms,
  peak,
  recentMaxRms,
  recentPeak,
  elapsedMs,
}: MicLevelClassificationInput): MicLevelHealth {
  if (
    peak >= MIC_CLIPPING_PEAK_THRESHOLD ||
    recentPeak >= MIC_CLIPPING_PEAK_THRESHOLD
  ) {
    return "clipping";
  }

  if (rms >= MIC_QUIET_RMS_THRESHOLD || recentMaxRms >= MIC_QUIET_RMS_THRESHOLD) {
    return "good";
  }

  if (elapsedMs >= MIC_QUIET_GRACE_MS) {
    return "too-quiet";
  }

  return "idle";
}

export function formatDbReadout(db: number): string {
  if (!Number.isFinite(db) || db <= -59.5) {
    return "-60 dB";
  }
  return `${Math.round(db)} dB`;
}
