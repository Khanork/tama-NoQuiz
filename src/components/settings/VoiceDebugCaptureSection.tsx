import { useCallback, useEffect, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Check,
  Loader2,
  Mic,
  Play,
  ShieldAlert,
  Square,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { isImeComposing } from "@/lib/ime";
import { formatDbReadout, rmsToMeterPercent } from "@/lib/mic-level";
import {
  EMPTY_VOICE_DEBUG_STATUS,
  base64WavToBytes,
  clearVoiceDebugSamples,
  deleteVoiceDebugSample,
  formatDebugDuration,
  getVoiceDebugStatus,
  readVoiceDebugSampleWavBase64,
  setVoiceDebugMode,
  startDebugSampleRecording,
  stopDebugSampleRecording,
  updateVoiceDebugExpectedText,
  type VoiceDebugMode,
  type VoiceDebugSample,
  type VoiceDebugStatus,
} from "@/services/voice-debug";
import type { MicLevelPayload } from "@/services/voice-input";

interface VoiceDebugCaptureSectionProps {
  onStatusMessage?: (type: "success" | "error", text: string) => void;
}

export function VoiceDebugCaptureSection({
  onStatusMessage,
}: VoiceDebugCaptureSectionProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<VoiceDebugStatus>(EMPTY_VOICE_DEBUG_STATUS);
  const [isUpdating, setIsUpdating] = useState(false);
  const [isStartingRecording, setIsStartingRecording] = useState(false);
  const [isStoppingRecording, setIsStoppingRecording] = useState(false);
  const [recordExpectedInput, setRecordExpectedInput] = useState("");
  const [liveMeterPercent, setLiveMeterPercent] = useState(0);
  const [liveDb, setLiveDb] = useState("-60 dB");
  const [liveClipping, setLiveClipping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [expectedDrafts, setExpectedDrafts] = useState<Record<string, string>>({});
  const [savedExpectedId, setSavedExpectedId] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
      audioUrlRef.current = null;
    }
    setPlayingId(null);
  }, []);

  const syncStatus = useCallback((next: VoiceDebugStatus) => {
    setStatus(next);
    setExpectedDrafts((prev) => {
      const merged: Record<string, string> = {};
      for (const sample of next.samples) {
        merged[sample.id] = prev[sample.id] ?? sample.expectedText;
      }
      return merged;
    });
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const next = await getVoiceDebugStatus();
      syncStatus(next);
    } catch (err) {
      console.error("Failed to fetch voice debug status:", err);
    }
  }, [syncStatus]);

  useEffect(() => {
    void refreshStatus();

    let disposed = false;
    let unlistenUpdated: UnlistenFn | null = null;
    let unlistenLevel: UnlistenFn | null = null;

    listen("voice-debug-updated", () => {
      if (!disposed) {
        void refreshStatus();
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenUpdated = fn;
        }
      })
      .catch(() => {});

    listen<MicLevelPayload>("voice-debug-level", (event) => {
      if (disposed) return;
      setLiveMeterPercent(rmsToMeterPercent(event.payload.rms));
      setLiveDb(formatDbReadout(event.payload.db));
      setLiveClipping(event.payload.clipping);
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenLevel = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlistenUpdated?.();
      unlistenLevel?.();
      stopPlayback();
    };
  }, [refreshStatus, stopPlayback]);

  const handleModeChange = async (mode: VoiceDebugMode) => {
    if (isUpdating || mode === status.mode) return;
    setError(null);
    setIsUpdating(true);
    stopPlayback();
    try {
      const next = await setVoiceDebugMode(mode);
      syncStatus(next);
      onStatusMessage?.(
        "success",
        mode === "off"
          ? t("settings.voiceDebugDisabledNotice")
          : mode === "ring5"
            ? t("settings.voiceDebugRing5Enabled")
            : t("settings.voiceDebugSample30Enabled")
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsUpdating(false);
    }
  };

  const handleStartSampleRecording = async () => {
    if (isStartingRecording || status.isRecordingSample) return;
    setError(null);
    setIsStartingRecording(true);
    stopPlayback();
    setLiveMeterPercent(0);
    setLiveDb("-60 dB");
    setLiveClipping(false);
    try {
      const next = await startDebugSampleRecording();
      syncStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStartingRecording(false);
    }
  };

  const handleStopSampleRecording = async () => {
    if (isStoppingRecording) return;
    setError(null);
    setIsStoppingRecording(true);
    try {
      const next = await stopDebugSampleRecording(recordExpectedInput);
      syncStatus(next);
      setRecordExpectedInput("");
      setLiveMeterPercent(0);
      setLiveDb("-60 dB");
      setLiveClipping(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await refreshStatus();
    } finally {
      setIsStoppingRecording(false);
    }
  };

  const handlePlaySample = async (sample: VoiceDebugSample) => {
    if (playingId === sample.id) {
      stopPlayback();
      return;
    }

    stopPlayback();
    setError(null);
    try {
      const base64 = await readVoiceDebugSampleWavBase64(sample.id);
      const bytes = base64WavToBytes(base64);
      const blob = new Blob([bytes], { type: "audio/wav" });
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      audioUrlRef.current = url;
      audioRef.current = audio;
      setPlayingId(sample.id);
      audio.onended = () => stopPlayback();
      audio.onerror = () => {
        stopPlayback();
        setError(t("settings.voiceDebugPlaybackFailed"));
      };
      await audio.play();
    } catch (err) {
      stopPlayback();
      setError(err instanceof Error ? err.message : t("settings.voiceDebugPlaybackFailed"));
    }
  };

  const handleSaveExpectedText = async (sampleId: string) => {
    const draft = expectedDrafts[sampleId] ?? "";
    setError(null);
    try {
      const next = await updateVoiceDebugExpectedText(sampleId, draft);
      syncStatus(next);
      setSavedExpectedId(sampleId);
      window.setTimeout(() => {
        setSavedExpectedId((curr) => (curr === sampleId ? null : curr));
      }, 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSample = async (sampleId: string) => {
    if (playingId === sampleId) {
      stopPlayback();
    }
    setError(null);
    try {
      const next = await deleteVoiceDebugSample(sampleId);
      syncStatus(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearAll = async () => {
    stopPlayback();
    setError(null);
    try {
      const next = await clearVoiceDebugSamples();
      syncStatus(next);
      setExpectedDrafts({});
      onStatusMessage?.("success", t("settings.voiceDebugCleared"));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const isEnabled = status.mode !== "off";

  return (
    <div className="border-t border-border pt-4 space-y-3">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{t("settings.voiceDebugTitle")}</span>
            <Badge variant={isEnabled ? "warning" : "neutral"} className="text-[11px]">
              {isEnabled
                ? `${status.sampleCount} / ${status.maxSamples}`
                : t("settings.voiceDebugModeOff")}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            {t("settings.voiceDebugDescription")}
          </p>
        </div>

        <div className="w-full shrink-0 lg:min-w-[280px] lg:max-w-[420px]">
          <div className="flex overflow-hidden rounded-lg border">
            {(
              [
                { value: "off", label: t("settings.voiceDebugModeOff") },
                { value: "ring5", label: t("settings.voiceDebugModeRing5") },
                { value: "sample30", label: t("settings.voiceDebugModeSample30") },
              ] as const
            ).map((option, idx) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={status.mode === option.value}
                disabled={isUpdating || status.isRecordingSample || isStoppingRecording}
                onClick={() => void handleModeChange(option.value)}
                className={`flex-1 px-2 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                  idx > 0 ? "border-l" : ""
                } ${
                  status.mode === option.value
                    ? "bg-primary text-primary-foreground"
                    : "hover:bg-muted"
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Explicit privacy notice right beside the capture toggle */}
      <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" />
        <span>{t("settings.voiceDebugPrivacyWarning")}</span>
      </div>

      {isEnabled && (
        <div className="rounded-lg border bg-muted/20 p-3.5 space-y-3">
          {/* Manual sample recording control (works in both Ring5 and Sample30, ideal for building a 10-30 clip test set) */}
          <div className="space-y-2">
            <label
              htmlFor="voice-debug-expected-input"
              className="block text-xs font-medium text-muted-foreground"
            >
              {t("settings.voiceDebugExpectedLabel")}
            </label>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                id="voice-debug-expected-input"
                value={recordExpectedInput}
                onChange={(e) => setRecordExpectedInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isImeComposing(e)) {
                    e.stopPropagation();
                  }
                }}
                placeholder={t("settings.voiceDebugExpectedPlaceholder")}
                disabled={isStoppingRecording}
                className="h-9 text-sm"
              />
              {status.isRecordingSample ? (
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={isStoppingRecording}
                  onClick={() => void handleStopSampleRecording()}
                  className="shrink-0"
                >
                  {isStoppingRecording ? (
                    <>
                      <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                      {t("settings.voiceDebugTranscribing")}
                    </>
                  ) : (
                    <>
                      <Square className="mr-1.5 size-3.5" />
                      {t("settings.voiceDebugStopRecord")}
                    </>
                  )}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isStartingRecording || isStoppingRecording}
                  onClick={() => void handleStartSampleRecording()}
                  className="shrink-0"
                >
                  {isStartingRecording ? (
                    <Loader2 className="mr-1.5 size-3.5 animate-spin" />
                  ) : (
                    <Mic className="mr-1.5 size-3.5" />
                  )}
                  {t("settings.voiceDebugStartRecord")}
                </Button>
              )}
            </div>

            {status.isRecordingSample && (
              <div className="space-y-1 pt-1">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="font-medium text-destructive">
                    {t("settings.voiceDebugRecordingLive")}
                  </span>
                  <span className="font-mono">
                    {liveDb}
                    {liveClipping ? ` · ${t("settings.micLevelClipping")}` : ""}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className={`h-full rounded-full transition-[width] duration-75 ${
                      liveClipping ? "bg-destructive" : "bg-emerald-500"
                    }`}
                    style={{ width: `${liveMeterPercent}%` }}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2.5">
            <div className="min-w-0 text-xs text-muted-foreground">
              <span>
                {t("settings.voiceDebugCountSummary", {
                  count: status.sampleCount,
                  max: status.maxSamples,
                })}
              </span>
              {status.tempDirPath && (
                <p className="truncate font-mono text-[11px] opacity-80" title={status.tempDirPath}>
                  {status.tempDirPath}
                </p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={status.sampleCount === 0 || status.isRecordingSample}
              onClick={() => void handleClearAll()}
              className="text-destructive hover:text-destructive shrink-0"
            >
              <Trash2 className="mr-1.5 size-3.5" />
              {t("settings.voiceDebugDeleteAll")}
            </Button>
          </div>

          {status.samples.length === 0 ? (
            <p className="py-2 text-center text-xs text-muted-foreground">
              {t("settings.voiceDebugEmpty")}
            </p>
          ) : (
            <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
              {status.samples.map((sample) => {
                const isPlaying = playingId === sample.id;
                const draft = expectedDrafts[sample.id] ?? sample.expectedText;
                const isDirty = draft.trim() !== sample.expectedText.trim();
                const isSaved = savedExpectedId === sample.id;

                return (
                  <div
                    key={sample.id}
                    className="rounded-md border bg-background p-2.5 space-y-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant={isPlaying ? "secondary" : "outline"}
                        className="h-7 px-2 text-xs"
                        onClick={() => void handlePlaySample(sample)}
                      >
                        {isPlaying ? (
                          <>
                            <Square className="mr-1 size-3" />
                            {t("settings.voiceDebugStopPlay")}
                          </>
                        ) : (
                          <>
                            <Play className="mr-1 size-3" />
                            {t("settings.voiceDebugPlay")}
                          </>
                        )}
                      </Button>

                      <span className="font-mono text-muted-foreground">
                        {formatDebugDuration(sample.durationMs)} · {formatDbReadout(sample.db)}
                      </span>

                      {sample.modelId && (
                        <Badge variant="neutral" className="text-[10px]">
                          {sample.modelId}
                        </Badge>
                      )}

                      {sample.clipping && (
                        <Badge variant="destructive-soft" className="text-[10px]">
                          <AlertTriangle className="mr-1 size-3" />
                          {t("settings.micLevelClipping")}
                        </Badge>
                      )}

                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="ml-auto size-7 text-muted-foreground hover:text-destructive"
                        title={t("common.delete")}
                        aria-label={t("common.delete")}
                        onClick={() => void handleDeleteSample(sample.id)}
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>

                    <div className="space-y-1">
                      <p className="text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {t("settings.voiceDebugAsrLabel")}:{" "}
                        </span>
                        {sample.transcript ? (
                          <span>{sample.transcript}</span>
                        ) : (
                          <span className="italic">{t("settings.voiceDebugNoTranscript")}</span>
                        )}
                      </p>

                      <div className="flex items-center gap-1.5">
                        <Input
                          value={draft}
                          onChange={(e) =>
                            setExpectedDrafts((prev) => ({
                              ...prev,
                              [sample.id]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isImeComposing(e) && isDirty) {
                              e.preventDefault();
                              void handleSaveExpectedText(sample.id);
                            }
                          }}
                          placeholder={t("settings.voiceDebugExpectedPlaceholder")}
                          aria-label={t("settings.voiceDebugExpectedLabel")}
                          className="h-7 text-xs"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant={isSaved ? "secondary" : "outline"}
                          disabled={!isDirty && !isSaved}
                          onClick={() => void handleSaveExpectedText(sample.id)}
                          className="h-7 px-2 text-xs shrink-0"
                        >
                          {isSaved ? (
                            <Check className="size-3.5" />
                          ) : (
                            t("common.save")
                          )}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
