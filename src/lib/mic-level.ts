export const MIC_QUIET_RMS_THRESHOLD = 0.006;
export const MIC_CLIPPING_PEAK_THRESHOLD = 0.98;
export const MIC_QUIET_GRACE_MS = 2500;
export const MIC_METER_MIN_DB = -55;
export const MIC_METER_MAX_DB = 0;
/**
 * Noise floor warning threshold (dBFS) for the Settings mic monitor.
 * Origin of -35 dBFS (measured in HUM-A on 2026-12-20):
 * - Bluetooth HFP median noise floor: -79.4 dBFS (-81.0 to -71.4 dBFS)
 * - Wired headset with 50 Hz mains hum median: -28.7 dBFS (legacy) / -24.5 dBFS (stage2)
 * - Wired headset silence clip (#20): -26.9 dBFS
 * -35 dBFS separates normal quiet mics from elevated hum/noise with ~6 dB margin.
 */
export const MIC_HIGH_NOISE_FLOOR_DB = -35;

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

export function isNoiseFloorHigh(noiseFloorDb: number | null | undefined): boolean {
  return (
    typeof noiseFloorDb === "number" &&
    Number.isFinite(noiseFloorDb) &&
    noiseFloorDb > MIC_HIGH_NOISE_FLOOR_DB
  );
}

export function formatNoiseFloorReadout(noiseFloorDb: number | null | undefined): string {
  if (typeof noiseFloorDb !== "number" || !Number.isFinite(noiseFloorDb)) {
    return "—";
  }
  if (noiseFloorDb <= -59.5) {
    return "-60 dBFS";
  }
  return `${Math.round(noiseFloorDb)} dBFS`;
}
