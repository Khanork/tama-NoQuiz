type AppUpdateCheckStatus =
  | "disabled"
  | "up-to-date"
  | "skipped"
  | "declined"
  | "installed"
  | "error";

export interface AppUpdateCheckResult {
  status: AppUpdateCheckStatus;
  version?: string;
  message?: string;
}

type AppUpdateAvailabilityStatus = "disabled" | "available" | "up-to-date" | "error";

export interface AppUpdateAvailabilityResult {
  status: AppUpdateAvailabilityStatus;
  version?: string;
  message?: string;
}

const DISABLED_MESSAGE =
  "Auto-updater is disabled in this custom local build to avoid overwriting local changes.";

export async function checkForAppUpdatesOnLaunch(): Promise<void> {
  // Intentionally disabled in this custom local build.
}

export async function checkForAppUpdatesManually(): Promise<AppUpdateCheckResult> {
  return { status: "disabled", message: DISABLED_MESSAGE };
}

export async function getAvailableAppUpdate(): Promise<AppUpdateAvailabilityResult> {
  return { status: "disabled", message: DISABLED_MESSAGE };
}
