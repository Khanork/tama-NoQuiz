import { AlertTriangle, RefreshCw, X } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import type { AudioWarningKind } from "@/hooks/useVoiceTurnController";

interface AudioWarningBannerProps {
  kind: AudioWarningKind;
  onDismiss: () => void;
  onReconnect?: () => void;
  reconnecting?: boolean;
}

export function AudioWarningBanner({
  kind,
  onDismiss,
  onReconnect,
  reconnecting = false,
}: AudioWarningBannerProps) {
  const { t } = useI18n();
  const isDeviceError = kind === "device-error";

  return (
    <Alert
      variant={isDeviceError ? "destructive" : "default"}
      className={`mx-4 mt-2 mb-0 flex items-start gap-2.5 ${
        isDeviceError
          ? ""
          : "border-amber-500/40 bg-amber-500/10 text-foreground [&>svg]:text-amber-600 dark:[&>svg]:text-amber-400"
      }`}
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <AlertTitle className="text-xs font-semibold">
          {isDeviceError
            ? t("audioWarning.deviceErrorTitle")
            : t("audioWarning.clippingTitle")}
        </AlertTitle>
        <AlertDescription className="text-xs">
          {isDeviceError
            ? t("audioWarning.deviceErrorDescription")
            : t("audioWarning.clippingDescription")}
        </AlertDescription>
        {isDeviceError && onReconnect && (
          <div className="mt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 px-2.5 text-xs"
              disabled={reconnecting}
              onClick={onReconnect}
            >
              <RefreshCw
                className={`mr-1.5 size-3 ${reconnecting ? "animate-spin" : ""}`}
              />
              {reconnecting
                ? t("audioWarning.reconnecting")
                : t("audioWarning.reconnectMic")}
            </Button>
          </div>
        )}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-6 shrink-0"
        onClick={onDismiss}
        title={t("audioWarning.dismiss")}
        aria-label={t("audioWarning.dismiss")}
      >
        <X className="size-3.5" />
      </Button>
    </Alert>
  );
}
