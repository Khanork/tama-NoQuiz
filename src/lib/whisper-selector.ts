import type { WhisperModelInfo, WhisperModelStatus } from "@/services/whisper-local";
import type { WhisperModelId } from "@/types";

export interface WhisperSelectorModelAction {
  primaryAction: "cancel" | "download" | "load" | "none";
  canDelete: boolean;
  isInspectedActive: boolean;
  isInspectedDownloaded: boolean;
}

/**
 * Determine whether choosing `targetModelId` in the Settings dropdown should
 * switch the backend Whisper model immediately or only preview it in the UI.
 *
 * Selecting an undownloaded model MUST NEVER unload the currently active model;
 * the user inspects it first and clicks Download to install & switch.
 */
export function shouldSwitchWhisperModelOnSelect(
  models: readonly WhisperModelInfo[],
  targetModelId: WhisperModelId,
  activeLoadedModelId: WhisperModelId | null
): boolean {
  const target = models.find((model) => model.id === targetModelId);
  if (!target || !target.exists) {
    return false;
  }
  return activeLoadedModelId !== targetModelId;
}

export function getWhisperSelectorAction(
  inspectedModel: WhisperModelInfo | null,
  status: WhisperModelStatus | null,
  isDownloading: boolean
): WhisperSelectorModelAction {
  const isInspectedDownloaded = inspectedModel
    ? inspectedModel.exists
    : Boolean(status?.model_exists);
  const isInspectedActive = inspectedModel
    ? inspectedModel.loaded ||
      (status?.loaded === true && status.loaded_model_id === inspectedModel.id)
    : Boolean(status?.loaded);

  if (isDownloading) {
    return {
      primaryAction: "cancel",
      canDelete: false,
      isInspectedActive,
      isInspectedDownloaded,
    };
  }

  if (!isInspectedDownloaded) {
    return {
      primaryAction: "download",
      canDelete: false,
      isInspectedActive: false,
      isInspectedDownloaded: false,
    };
  }

  if (!isInspectedActive) {
    return {
      primaryAction: "load",
      canDelete: true,
      isInspectedActive: false,
      isInspectedDownloaded: true,
    };
  }

  return {
    primaryAction: "none",
    canDelete: true,
    isInspectedActive: true,
    isInspectedDownloaded: true,
  };
}
