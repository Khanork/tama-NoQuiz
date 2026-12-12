import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ChevronDown } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Progress } from "@/components/ui/progress";
import { useI18n } from "@/i18n";
import { setStoredVoicevoxCpuThreads } from "@/services/tts";

interface DownloadState {
  in_progress: boolean;
  progress: number;
  total_size: number;
  downloaded_size: number;
  status: string;
  error: string | null;
}

interface VoicevoxStatus {
  running: boolean;
  installed: boolean;
  path: string | null;
  pid: number | null;
  managed_by_us: boolean;
  can_download: boolean;
  platform: string;
  configured_cpu_threads: number | null;
  effective_cpu_threads: number;
  physical_cpu_cores: number;
  logical_cpu_cores: number;
  running_cpu_threads: number | null;
  download: DownloadState;
}

interface VoicevoxControlProps {
  onStatusChange?: (running: boolean) => void;
  compact?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

export function VoicevoxControl({ onStatusChange, compact = false }: VoicevoxControlProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<VoicevoxStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionInProgress, setActionInProgress] = useState<
    "starting" | "stopping" | "restarting" | "downloading" | null
  >(null);
  const [downloadProgress, setDownloadProgress] = useState<DownloadState | null>(null);
  const [externalRestartHint, setExternalRestartHint] = useState(false);

  const checkStatus = useCallback(async () => {
    try {
      const data = await invoke<VoicevoxStatus>("voicevox_status");
      setStatus(data);
      onStatusChange?.(data.running);

      if (actionInProgress === "downloading" && !data.download.in_progress && downloadProgress?.status === "complete") {
        setActionInProgress(null);
        setLoading(false);
        setDownloadProgress(null);
      }
    } catch (err) {
      console.error("Failed to check VOICEVOX status:", err);
    }
  }, [onStatusChange, actionInProgress, downloadProgress?.status]);

  useEffect(() => {
    checkStatus();
    const interval = setInterval(checkStatus, actionInProgress === "downloading" ? 1000 : 5000);
    return () => clearInterval(interval);
  }, [checkStatus, actionInProgress]);

  // Listen for download progress events
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    listen<DownloadState>("voicevox-download-progress", (event) => {
      if (disposed) return;
      setDownloadProgress(event.payload);
      if (event.payload.status === "complete" || event.payload.status === "cancelled") {
        setActionInProgress(null);
        setLoading(false);
        if (event.payload.status === "cancelled") {
          setDownloadProgress(null);
        }
      }
      if (event.payload.error) {
        setError(event.payload.error);
        setActionInProgress(null);
        setLoading(false);
      }
    })
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const downloadVoicevox = async (allowUnverified = false) => {
    setLoading(true);
    setError(null);
    setActionInProgress("downloading");

    try {
      await invoke("download_voicevox", { allowUnverified });
      await checkStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNVERIFIED_SHA256") && !allowUnverified) {
        const proceed = window.confirm(t("voicevox.unverifiedHashConfirm"));
        if (proceed) {
          await downloadVoicevox(true);
          return;
        }
        setError(t("voicevox.unverifiedHashAborted"));
      } else if (!msg.toLowerCase().includes("cancelled")) {
        setError(msg);
      }
    } finally {
      setActionInProgress(null);
      setLoading(false);
    }
  };

  const cancelDownloadVoicevox = async () => {
    try {
      await invoke("cancel_voicevox_download");
    } catch (err) {
      console.error("Failed to cancel VOICEVOX download:", err);
    }
  };

  const startVoicevox = async () => {
    setLoading(true);
    setError(null);
    setActionInProgress("starting");

    try {
      // Stop SBV2 first
      await invoke("stop_sbv2", { port: 5001 }).catch(() => {});
      await invoke("start_voicevox");
      await checkStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setActionInProgress(null);
    }
  };

  const stopVoicevox = async () => {
    setLoading(true);
    setError(null);
    setActionInProgress("stopping");

    try {
      await invoke("stop_voicevox");
      setExternalRestartHint(false);
      await checkStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setActionInProgress(null);
    }
  };

  const handleCpuThreadsChange = async (value: string) => {
    const nextThreads = value === "auto" ? null : parseInt(value, 10);
    if (nextThreads !== null && (!Number.isInteger(nextThreads) || nextThreads < 1)) {
      return;
    }

    const willRestartManaged = Boolean(status?.running && status?.managed_by_us);
    setLoading(true);
    setError(null);
    if (willRestartManaged) {
      setActionInProgress("restarting");
    }

    try {
      const updated = await invoke<VoicevoxStatus>("set_voicevox_cpu_threads", {
        threads: nextThreads,
        restartIfRunning: willRestartManaged,
      });
      setStoredVoicevoxCpuThreads(updated.configured_cpu_threads);
      setStatus(updated);
      onStatusChange?.(updated.running);
      setExternalRestartHint(Boolean(updated.running && !updated.managed_by_us));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
      setActionInProgress(null);
    }
  };

  const isDownloading = actionInProgress === "downloading" || downloadProgress?.in_progress;
  const dlProgress = downloadProgress?.progress || 0;
  const dlStatus = downloadProgress?.status || "idle";

  if (compact) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Badge
            variant={
              status?.running ? "success" : isDownloading ? "info" : "destructive-soft"
            }
            className="gap-1.5 rounded px-2 py-1 text-xs"
          >
            <span
              className={`w-2 h-2 rounded-full ${
                status?.running
                  ? "bg-success"
                  : isDownloading
                  ? "bg-info animate-pulse"
                  : "bg-destructive"
              }`}
            />
            {isDownloading
              ? t("voicevox.downloading")
              : status?.running
              ? t("voicevox.running")
              : t("voicevox.stopped")}
          </Badge>
          {status?.running ? (
            <Button variant="outline" size="sm" onClick={stopVoicevox} disabled={loading} className="h-7 text-xs">
              {actionInProgress === "stopping" ? "..." : t("voicevox.stop")}
            </Button>
          ) : status?.installed ? (
            <Button variant="default" size="sm" onClick={startVoicevox} disabled={loading} className="h-7 text-xs">
              {actionInProgress === "starting" ? "..." : t("voicevox.start")}
            </Button>
          ) : isDownloading ? (
            dlStatus === "downloading" ? (
              <Button variant="outline" size="sm" onClick={cancelDownloadVoicevox} className="h-7 text-xs">
                {t("common.cancel")}
              </Button>
            ) : null
          ) : status?.can_download ? (
            <Button variant="default" size="sm" onClick={() => void downloadVoicevox(false)} disabled={loading} className="h-7 text-xs">
              {t("voicevox.download")}
            </Button>
          ) : (
            <a href="https://voicevox.hiroshiba.jp/" target="_blank" rel="noopener noreferrer" className="text-primary text-xs hover:underline">
              {t("voicevox.install")}
            </a>
          )}
        </div>
        {isDownloading && (
          <div className="space-y-1">
            <Progress size="sm" tone="info" value={dlProgress} />
            <p className="text-xs text-muted-foreground">
              {dlStatus === "downloading" && `${dlProgress}% - ${formatBytes(downloadProgress?.downloaded_size || 0)}`}
              {dlStatus === "extracting" && t("voicevox.extracting")}
            </p>
          </div>
        )}
        {error && <p className="text-destructive text-xs">{error}</p>}
      </div>
    );
  }

  return (
    <Card className="gap-3 py-3">
      <CardContent className="space-y-3 px-5 pt-0">
        <div className="text-sm space-y-1">
          <p>
            <span className="font-medium">{t("voicevox.statusLabel")}</span>{" "}
            {status?.running ? (
              <span className="text-success">{t("voicevox.runningOnHost")}</span>
            ) : isDownloading ? (
              <span className="text-info">{t("voicevox.downloadingEngine")}</span>
            ) : (
              <span className="text-destructive">{t("voicevox.notRunning")}</span>
            )}
          </p>
          {status?.installed && status.path && (
            <p className="text-muted-foreground text-xs truncate">
              <span className="font-medium">{t("voicevox.pathLabel")}</span> {status.path}
            </p>
          )}
        </div>

        {isDownloading && (
          <div className="space-y-2">
            <Progress tone="info" value={dlProgress} />
            <p className="text-sm text-muted-foreground text-center">
              {dlStatus === "downloading" && <>Downloading: {dlProgress}% ({formatBytes(downloadProgress?.downloaded_size || 0)} / {formatBytes(downloadProgress?.total_size || 0)})</>}
              {dlStatus === "extracting" && t("voicevox.extractingArchive")}
              {dlStatus === "starting" && t("voicevox.startingDownload")}
            </p>
          </div>
        )}

        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {status && !status.installed && !status.running && !isDownloading && (
          <Alert>
            <AlertDescription>
              {status.can_download ? (
                <>{t("voicevox.notInstalledDownload")}</>
              ) : (
                <>
                  {t("voicevox.notInstalledManual", { platform: status.platform })}{" "}
                  <a href="https://voicevox.hiroshiba.jp/" target="_blank" rel="noopener noreferrer" className="text-primary font-medium hover:underline">
                    {t("voicevox.downloadManual")}
                  </a>
                </>
              )}
            </AlertDescription>
          </Alert>
        )}

        <div className="flex gap-2">
          {status?.running ? (
            <Button variant="outline" onClick={stopVoicevox} disabled={loading} className="flex-1">
              {actionInProgress === "stopping" ? t("voicevox.stopping") : t("voicevox.stopEngine")}
            </Button>
          ) : status?.installed ? (
            <Button onClick={startVoicevox} disabled={loading} className="flex-1">
              {actionInProgress === "starting" ? t("voicevox.starting") : t("voicevox.startEngine")}
            </Button>
          ) : isDownloading ? (
            <>
              <Button disabled className="flex-1">{t("voicevox.downloading")}</Button>
              {dlStatus === "downloading" && (
                <Button variant="outline" onClick={cancelDownloadVoicevox}>
                  {t("common.cancel")}
                </Button>
              )}
            </>
          ) : status?.can_download ? (
            <Button onClick={() => void downloadVoicevox(false)} disabled={loading} className="flex-1">
              {t("voicevox.downloadEngineSize")}
            </Button>
          ) : (
            <Button asChild className="flex-1">
              <a href="https://voicevox.hiroshiba.jp/" target="_blank" rel="noopener noreferrer">{t("voicevox.downloadEngine")}</a>
            </Button>
          )}
          <Button variant="ghost" onClick={checkStatus} disabled={loading || !!isDownloading}>
            {t("common.refresh")}
          </Button>
        </div>

        {actionInProgress === "starting" && (
          <p className="text-sm text-muted-foreground text-center">
            {t("voicevox.startingEngine")}
          </p>
        )}

        {actionInProgress === "restarting" && status && (
          <p className="text-sm text-muted-foreground text-center">
            {t("voicevox.cpuThreadsRestarting", {
              threads: status.effective_cpu_threads,
            })}
          </p>
        )}

        {status && (
          <div className="border-t border-border pt-3 space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <label
                htmlFor="voicevox-cpu-threads-select"
                className="text-xs font-medium text-foreground"
              >
                {t("voicevox.cpuThreadsLabel")}
              </label>
              <div className="relative min-w-[200px]">
                <select
                  id="voicevox-cpu-threads-select"
                  value={
                    status.configured_cpu_threads === null
                      ? "auto"
                      : String(status.configured_cpu_threads)
                  }
                  onChange={(e) => void handleCpuThreadsChange(e.target.value)}
                  disabled={loading || !!isDownloading}
                  className="h-8 w-full appearance-none rounded-md border border-input bg-background pl-2.5 pr-8 text-xs text-foreground shadow-xs transition-[color,box-shadow] outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <option value="auto">
                    {t("voicevox.cpuThreadsAuto", {
                      cores: status.physical_cpu_cores,
                    })}
                  </option>
                  {Array.from(
                    { length: Math.max(1, status.logical_cpu_cores) },
                    (_, index) => index + 1
                  ).map((threads) => (
                    <option key={threads} value={String(threads)}>
                      {t("voicevox.cpuThreadsOption", { threads })}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-foreground/80" />
              </div>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("voicevox.cpuThreadsHint")}
            </p>
            {externalRestartHint && status.running && !status.managed_by_us && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                {t("voicevox.cpuThreadsExternalHint")}
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
