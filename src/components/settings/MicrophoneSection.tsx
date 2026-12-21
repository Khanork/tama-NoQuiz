import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { AlertTriangle, CheckCircle2, ChevronDown, Mic, MicOff, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import {
  classifyMicLevel,
  formatDbReadout,
  formatNoiseFloorReadout,
  isNoiseFloorHigh,
  rmsToMeterPercent,
  type MicLevelHealth,
} from "@/lib/mic-level";
import {
  getConversationAccentPractice,
  getSelectedAudioInputDevice,
  getStoredAudioInputDevice,
  getVoiceTranscriptReviewMode,
  listAudioInputDevices,
  setConversationAccentPractice,
  setSelectedAudioInputDevice,
  setVoiceTranscriptReviewMode,
  startMicMonitor,
  stopMicMonitor,
  type AudioInputDeviceInfo,
  type MicLevelPayload,
  type VoiceTranscriptReviewMode,
} from "@/services/voice-input";

const SYSTEM_DEFAULT_VALUE = "__system_default__";
const SELECT_CLASSNAME =
  "h-10 w-full appearance-none rounded-lg border border-input bg-background px-3 pr-9 text-sm text-foreground shadow-xs outline-none transition-colors hover:border-foreground/20 focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

interface MicrophoneSectionProps {
  onStatusMessage?: (type: "success" | "error", text: string) => void;
}

export function MicrophoneSection({ onStatusMessage }: MicrophoneSectionProps) {
  const { t } = useI18n();
  const [devices, setDevices] = useState<AudioInputDeviceInfo[]>([]);
  const [selectedDevice, setSelectedDevice] = useState<string | null>(() =>
    getStoredAudioInputDevice()
  );
  const [reviewMode, setReviewMode] = useState<VoiceTranscriptReviewMode>(() =>
    getVoiceTranscriptReviewMode()
  );
  const [accentPractice, setAccentPractice] = useState<boolean>(() =>
    getConversationAccentPractice()
  );
  const [loadingDevices, setLoadingDevices] = useState(false);
  const [isTesting, setIsTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [activeDeviceName, setActiveDeviceName] = useState<string | null>(null);
  const [fellBackToDefault, setFellBackToDefault] = useState(false);
  const [meterPercent, setMeterPercent] = useState(0);
  const [peakPercent, setPeakPercent] = useState(0);
  const [dbReadout, setDbReadout] = useState("-60 dB");
  const [noiseFloorDb, setNoiseFloorDb] = useState<number | null>(null);
  const [health, setHealth] = useState<MicLevelHealth>("idle");

  const isTestingRef = useRef(false);
  const testStartedAtRef = useRef(0);
  const recentMaxRmsRef = useRef(0);
  const recentPeakRef = useRef(0);
  const unlistenRef = useRef<UnlistenFn | null>(null);

  const resetMeter = useCallback(() => {
    recentMaxRmsRef.current = 0;
    recentPeakRef.current = 0;
    setMeterPercent(0);
    setPeakPercent(0);
    setDbReadout("-60 dB");
    setNoiseFloorDb(null);
    setHealth("idle");
    setFellBackToDefault(false);
  }, []);

  const refreshDevices = useCallback(async () => {
    setLoadingDevices(true);
    try {
      const [list, saved] = await Promise.all([
        listAudioInputDevices(),
        getSelectedAudioInputDevice(),
      ]);
      setDevices(list);
      setSelectedDevice(saved);
    } catch (err) {
      console.error("Failed to list audio input devices:", err);
    } finally {
      setLoadingDevices(false);
    }
  }, []);

  useEffect(() => {
    void refreshDevices();
  }, [refreshDevices]);

  useEffect(() => {
    const syncReviewPrefs = () => {
      setReviewMode(getVoiceTranscriptReviewMode());
      setAccentPractice(getConversationAccentPractice());
    };
    window.addEventListener("tama-config-changed", syncReviewPrefs);
    return () => window.removeEventListener("tama-config-changed", syncReviewPrefs);
  }, []);

  const stopTest = useCallback(async () => {
    isTestingRef.current = false;
    setIsTesting(false);
    if (unlistenRef.current) {
      unlistenRef.current();
      unlistenRef.current = null;
    }
    try {
      await stopMicMonitor();
    } catch {
      // ignore stop errors when already stopped
    }
    setActiveDeviceName(null);
    resetMeter();
  }, [resetMeter]);

  const startTest = useCallback(
    async (deviceOverride?: string | null) => {
      setTestError(null);
      resetMeter();
      if (unlistenRef.current) {
        unlistenRef.current();
        unlistenRef.current = null;
      }

      const target = deviceOverride === undefined ? selectedDevice : deviceOverride;
      testStartedAtRef.current = Date.now();
      isTestingRef.current = true;
      setIsTesting(true);

      let cancelled = false;
      try {
        const unlisten = await listen<MicLevelPayload>("mic-monitor-level", (event) => {
          if (!isTestingRef.current) return;
          const payload = event.payload;
          // Gently decay recent peak/RMS so the status reacts to changes while remaining readable.
          recentMaxRmsRef.current = Math.max(payload.rms, recentMaxRmsRef.current * 0.94);
          recentPeakRef.current = Math.max(payload.peak, recentPeakRef.current * 0.92);

          const nextMeter = rmsToMeterPercent(payload.rms);
          const nextPeak = rmsToMeterPercent(recentPeakRef.current);
          const elapsedMs = Date.now() - testStartedAtRef.current;

          setMeterPercent(nextMeter);
          setPeakPercent(nextPeak);
          setDbReadout(formatDbReadout(payload.db));
          setNoiseFloorDb(
            typeof payload.noiseFloorDb === "number" && Number.isFinite(payload.noiseFloorDb)
              ? payload.noiseFloorDb
              : null
          );
          setActiveDeviceName(payload.deviceName);
          setFellBackToDefault(payload.fellBackToDefault);
          setHealth(
            classifyMicLevel({
              rms: payload.rms,
              peak: payload.peak,
              recentMaxRms: recentMaxRmsRef.current,
              recentPeak: recentPeakRef.current,
              elapsedMs,
            })
          );
        });

        if (cancelled || !isTestingRef.current) {
          unlisten();
          return;
        }
        unlistenRef.current = unlisten;

        const openedDevice = await startMicMonitor(target);
        if (isTestingRef.current) {
          setActiveDeviceName(openedDevice);
        }
      } catch (err) {
        cancelled = true;
        isTestingRef.current = false;
        setIsTesting(false);
        if (unlistenRef.current) {
          unlistenRef.current();
          unlistenRef.current = null;
        }
        const message =
          err instanceof Error ? err.message : t("settings.micTestFailed");
        setTestError(message);
      }
    },
    [resetMeter, selectedDevice, t]
  );

  // Stop the monitor automatically if the user leaves Settings.
  useEffect(() => {
    return () => {
      isTestingRef.current = false;
      if (unlistenRef.current) {
        unlistenRef.current();
        unlistenRef.current = null;
      }
      void stopMicMonitor().catch(() => {});
    };
  }, []);

  const handleSelectDevice = async (rawValue: string) => {
    const nextDevice = rawValue === SYSTEM_DEFAULT_VALUE ? null : rawValue;
    try {
      const saved = await setSelectedAudioInputDevice(nextDevice);
      setSelectedDevice(saved);
      onStatusMessage?.(
        "success",
        saved
          ? t("settings.micSaved", { device: saved })
          : t("settings.micSavedDefault")
      );
      if (isTestingRef.current) {
        await startTest(saved);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      onStatusMessage?.("error", message);
    }
  };

  const selectedMissing =
    selectedDevice !== null &&
    devices.length > 0 &&
    !devices.some((d) => d.name === selectedDevice);

  const selectValue = selectedDevice ?? SYSTEM_DEFAULT_VALUE;
  const barColorClass =
    health === "clipping"
      ? "bg-destructive"
      : health === "too-quiet"
        ? "bg-amber-500"
        : meterPercent >= 82
          ? "bg-amber-500"
          : "bg-emerald-500";

  return (
    <div className="py-4 space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="text-sm font-medium">{t("settings.microphone")}</div>
          <p className="text-sm text-muted-foreground">
            {t("settings.microphoneDescription")}
          </p>
        </div>

        <div className="w-full shrink-0 lg:min-w-[280px] lg:max-w-[420px] space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <select
                id="audio-input-device-select"
                aria-label={t("settings.microphone")}
                className={SELECT_CLASSNAME}
                value={selectValue}
                disabled={loadingDevices}
                onChange={(e) => void handleSelectDevice(e.target.value)}
              >
                <option value={SYSTEM_DEFAULT_VALUE}>
                  {t("settings.micSystemDefault")}
                </option>
                {selectedMissing && selectedDevice && (
                  <option value={selectedDevice}>
                    {selectedDevice} — {t("settings.micDisconnected")}
                  </option>
                )}
                {devices.map((device) => (
                  <option key={device.name} value={device.name}>
                    {device.name}
                    {device.isDefault ? ` (${t("settings.micDefaultTag")})` : ""}
                    {device.isMonitor ? ` (${t("settings.micMonitorTag")})` : ""}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-foreground/80" />
            </div>

            <Button
              type="button"
              size="icon"
              variant="outline"
              className="h-10 w-10 shrink-0"
              disabled={loadingDevices}
              title={t("common.refresh")}
              aria-label={t("common.refresh")}
              onClick={() => void refreshDevices()}
            >
              <RefreshCw className={`size-4 ${loadingDevices ? "animate-spin" : ""}`} />
            </Button>
          </div>

          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={isTesting ? "destructive" : "outline"}
              onClick={() => (isTesting ? void stopTest() : void startTest())}
            >
              {isTesting ? (
                <>
                  <MicOff className="mr-1.5 size-3.5" />
                  {t("settings.micStopTest")}
                </>
              ) : (
                <>
                  <Mic className="mr-1.5 size-3.5" />
                  {t("settings.micStartTest")}
                </>
              )}
            </Button>

            {isTesting && (
              <span className="ml-auto font-mono text-xs text-muted-foreground">
                {dbReadout}
              </span>
            )}
          </div>
        </div>
      </div>

      {isTesting && (
        <div className="rounded-lg border bg-muted/25 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground truncate">
              {t("settings.micActiveDevice", {
                device: activeDeviceName || t("settings.micSystemDefault"),
              })}
            </span>
            {health === "good" && (
              <Badge variant="success" className="text-[11px]">
                <CheckCircle2 className="mr-1 size-3" />
                {t("settings.micLevelGood")}
              </Badge>
            )}
            {health === "too-quiet" && (
              <Badge variant="warning" className="text-[11px]">
                <AlertTriangle className="mr-1 size-3" />
                {t("settings.micLevelTooQuiet")}
              </Badge>
            )}
            {health === "clipping" && (
              <Badge variant="destructive-soft" className="text-[11px]">
                <AlertTriangle className="mr-1 size-3" />
                {t("settings.micLevelClipping")}
              </Badge>
            )}
          </div>

          {/* Live VU meter bar with peak marker */}
          <div
            role="meter"
            aria-label={t("settings.micLevelMeter")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={meterPercent}
            className="relative h-3 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full rounded-full transition-[width,background-color] duration-75 ${barColorClass}`}
              style={{ width: `${meterPercent}%` }}
            />
            {peakPercent > 2 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-foreground/70 transition-[left] duration-100"
                style={{ left: `min(${peakPercent}%, calc(100% - 2px))` }}
              />
            )}
          </div>

          <p className="text-xs text-muted-foreground">
            {health === "clipping"
              ? t("settings.micLevelClippingHint")
              : health === "too-quiet"
                ? t("settings.micLevelTooQuietHint")
                : health === "good"
                  ? t("settings.micLevelGoodHint")
                  : t("settings.micLevelIdleHint")}
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{t("settings.micNoiseFloorLabel")}</span>
            <span
              className={`font-mono ${
                isNoiseFloorHigh(noiseFloorDb)
                  ? "text-amber-600 dark:text-amber-400 font-medium"
                  : "text-muted-foreground"
              }`}
            >
              {formatNoiseFloorReadout(noiseFloorDb)}
            </span>
          </div>

          {isNoiseFloorHigh(noiseFloorDb) && (
            <p className="flex items-start gap-1.5 text-xs text-amber-600 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>{t("settings.micNoiseFloorHighWarning")}</span>
            </p>
          )}

          {fellBackToDefault && (
            <p className="text-xs text-amber-600 dark:text-amber-400">
              {t("settings.micFallbackNotice")}
            </p>
          )}
        </div>
      )}

      {selectedMissing && !isTesting && (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          {t("settings.micDisconnectedNotice")}
        </p>
      )}

      {testError && (
        <p className="text-xs text-destructive">{testError}</p>
      )}

      <div className="border-t pt-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="text-sm font-medium">{t("voiceReview.settingTitle")}</div>
            <p className="text-sm text-muted-foreground">
              {t("voiceReview.settingDescription")}
            </p>
          </div>
          <div className="relative w-full shrink-0 lg:min-w-[280px] lg:max-w-[420px]">
            <select
              id="voice-transcript-review-select"
              aria-label={t("voiceReview.settingTitle")}
              className={SELECT_CLASSNAME}
              value={reviewMode}
              onChange={(event) => {
                const next = event.target.value as VoiceTranscriptReviewMode;
                setVoiceTranscriptReviewMode(next);
                setReviewMode(next);
              }}
            >
              <option value="low-confidence">{t("voiceReview.modeLowConfidence")}</option>
              <option value="always">{t("voiceReview.modeAlways")}</option>
              <option value="off">{t("voiceReview.modeOff")}</option>
            </select>
            <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-foreground/80" />
          </div>
        </div>
      </div>

      <div className="border-t pt-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            <label
              htmlFor="conversation-accent-practice-toggle"
              className="text-sm font-medium cursor-pointer"
            >
              {t("voiceReview.accentPracticeTitle")}
            </label>
            <p className="text-sm text-muted-foreground">
              {t("voiceReview.accentPracticeDescription")}
            </p>
          </div>
          <div className="flex h-9 items-center justify-start lg:justify-end">
            <input
              type="checkbox"
              id="conversation-accent-practice-toggle"
              checked={accentPractice}
              onChange={(event) => {
                const next = event.target.checked;
                setConversationAccentPractice(next);
                setAccentPractice(next);
              }}
              className="border-input h-4 w-4 rounded"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
