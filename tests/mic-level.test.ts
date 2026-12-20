import { beforeEach, describe, expect, it } from "vitest";
import {
  MIC_CLIPPING_PEAK_THRESHOLD,
  MIC_HIGH_NOISE_FLOOR_DB,
  MIC_QUIET_GRACE_MS,
  MIC_QUIET_RMS_THRESHOLD,
  classifyMicLevel,
  formatDbReadout,
  formatNoiseFloorReadout,
  isNoiseFloorHigh,
  rmsToMeterPercent,
} from "@/lib/mic-level";
import {
  clearStoredAudioInputDevice,
  getStoredAudioInputDevice,
  setStoredAudioInputDevice,
} from "@/services/voice-input";

describe("mic-level utilities", () => {
  it("maps linear RMS to a smooth perceptual 0..100 meter percentage", () => {
    expect(rmsToMeterPercent(0)).toBe(0);
    expect(rmsToMeterPercent(-0.1)).toBe(0);
    expect(rmsToMeterPercent(Number.NaN)).toBe(0);
    expect(rmsToMeterPercent(1.0)).toBe(100);

    const quiet = rmsToMeterPercent(0.005);
    const speech = rmsToMeterPercent(0.05);
    const loud = rmsToMeterPercent(0.5);
    expect(quiet).toBeGreaterThan(0);
    expect(speech).toBeGreaterThan(quiet);
    expect(loud).toBeGreaterThan(speech);
    expect(loud).toBeLessThan(100);
  });

  it("classifies idle, too-quiet, good, and clipping mic states accurately", () => {
    expect(
      classifyMicLevel({
        rms: 0.001,
        peak: 0.002,
        recentMaxRms: 0.001,
        recentPeak: 0.002,
        elapsedMs: 500,
      })
    ).toBe("idle");

    expect(
      classifyMicLevel({
        rms: 0.001,
        peak: 0.002,
        recentMaxRms: 0.001,
        recentPeak: 0.002,
        elapsedMs: MIC_QUIET_GRACE_MS,
      })
    ).toBe("too-quiet");

    expect(
      classifyMicLevel({
        rms: MIC_QUIET_RMS_THRESHOLD + 0.02,
        peak: 0.25,
        recentMaxRms: 0.03,
        recentPeak: 0.25,
        elapsedMs: 4000,
      })
    ).toBe("good");

    expect(
      classifyMicLevel({
        rms: 0.2,
        peak: MIC_CLIPPING_PEAK_THRESHOLD,
        recentMaxRms: 0.2,
        recentPeak: MIC_CLIPPING_PEAK_THRESHOLD,
        elapsedMs: 1200,
      })
    ).toBe("clipping");
  });

  it("formats dB readouts with a -60 dB floor", () => {
    expect(formatDbReadout(-72)).toBe("-60 dB");
    expect(formatDbReadout(-24.4)).toBe("-24 dB");
    expect(formatDbReadout(0)).toBe("0 dB");
  });

  it("flags noise floor strictly above threshold and formats safely", () => {
    expect(MIC_HIGH_NOISE_FLOOR_DB).toBe(-35);
    expect(isNoiseFloorHigh(undefined)).toBe(false);
    expect(isNoiseFloorHigh(null)).toBe(false);
    expect(isNoiseFloorHigh(Number.NaN)).toBe(false);
    expect(isNoiseFloorHigh(-60)).toBe(false);
    expect(isNoiseFloorHigh(-35)).toBe(false);
    expect(isNoiseFloorHigh(-34.9)).toBe(true);
    expect(isNoiseFloorHigh(-26.9)).toBe(true);

    expect(formatNoiseFloorReadout(undefined)).toBe("—");
    expect(formatNoiseFloorReadout(null)).toBe("—");
    expect(formatNoiseFloorReadout(Number.NaN)).toBe("—");
    expect(formatNoiseFloorReadout(-72)).toBe("-60 dBFS");
    expect(formatNoiseFloorReadout(-26.9)).toBe("-27 dBFS");
  });
});

describe("audio input device storage", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        removeItem: (key: string) => {
          store.delete(key);
        },
        clear: () => store.clear(),
      },
    });
    if (typeof globalThis.window === "undefined") {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          dispatchEvent: () => true,
        },
      });
    } else if (typeof globalThis.window.dispatchEvent !== "function") {
      globalThis.window.dispatchEvent = () => true;
    }
  });

  it("round-trips stored microphone name and clears empty values", () => {
    expect(getStoredAudioInputDevice()).toBeNull();
    setStoredAudioInputDevice("  USB Headset Mic  ");
    expect(getStoredAudioInputDevice()).toBe("USB Headset Mic");
    setStoredAudioInputDevice("   ");
    expect(getStoredAudioInputDevice()).toBeNull();
    setStoredAudioInputDevice("Built-in Mic");
    clearStoredAudioInputDevice();
    expect(getStoredAudioInputDevice()).toBeNull();
  });
});
