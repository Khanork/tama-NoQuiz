import { describe, expect, it } from "vitest";
import {
  getWhisperSelectorAction,
  shouldSwitchWhisperModelOnSelect,
} from "@/lib/whisper-selector";
import type { WhisperModelInfo, WhisperModelStatus } from "@/services/whisper-local";

const MODELS: WhisperModelInfo[] = [
  {
    id: "base",
    label: "Base (~142 MB)",
    filename: "ggml-base.bin",
    approx_size_mb: 142,
    exists: true,
    size_bytes: 147_951_465,
    selected: true,
    loaded: true,
  },
  {
    id: "small-q5_1",
    label: "Small Q5_1 (~182 MB)",
    filename: "ggml-small-q5_1.bin",
    approx_size_mb: 182,
    exists: false,
    size_bytes: 0,
    selected: false,
    loaded: false,
  },
  {
    id: "small",
    label: "Small (~466 MB)",
    filename: "ggml-small.bin",
    approx_size_mb: 466,
    exists: true,
    size_bytes: 487_601_967,
    selected: false,
    loaded: false,
  },
];

const ACTIVE_BASE_STATUS: WhisperModelStatus = {
  loaded: true,
  model_exists: true,
  model_path: "/tmp/ggml-base.bin",
  model_size_bytes: 147_951_465,
  is_downloading: false,
  selected_model_id: "base",
  loaded_model_id: "base",
  backend: "CPU",
  vulkan_compiled: false,
  configured_cpu_threads: null,
  effective_cpu_threads: 3,
  default_cpu_threads: 3,
  physical_cpu_cores: 4,
  logical_cpu_cores: 8,
};

describe("whisper selector state logic", () => {
  it("never switches or unloads the active model when inspecting an undownloaded model", () => {
    expect(shouldSwitchWhisperModelOnSelect(MODELS, "small-q5_1", "base")).toBe(false);
    expect(shouldSwitchWhisperModelOnSelect(MODELS, "large-v3-turbo-q5_0", "base")).toBe(false);
  });

  it("switches immediately when selecting a different already-downloaded model", () => {
    expect(shouldSwitchWhisperModelOnSelect(MODELS, "small", "base")).toBe(true);
    expect(shouldSwitchWhisperModelOnSelect(MODELS, "base", "base")).toBe(false);
  });

  it("shows actions for the inspected model instead of the active model", () => {
    // Previewing undownloaded small-q5_1 while base is loaded -> Download only, no Delete
    expect(getWhisperSelectorAction(MODELS[1], ACTIVE_BASE_STATUS, false)).toEqual({
      primaryAction: "download",
      canDelete: false,
      isInspectedActive: false,
      isInspectedDownloaded: false,
    });

    // Previewing downloaded but inactive small -> Load + Delete
    expect(getWhisperSelectorAction(MODELS[2], ACTIVE_BASE_STATUS, false)).toEqual({
      primaryAction: "load",
      canDelete: true,
      isInspectedActive: false,
      isInspectedDownloaded: true,
    });

    // Viewing active loaded base -> Delete available, no Download/Load button
    expect(getWhisperSelectorAction(MODELS[0], ACTIVE_BASE_STATUS, false)).toEqual({
      primaryAction: "none",
      canDelete: true,
      isInspectedActive: true,
      isInspectedDownloaded: true,
    });

    // While downloading -> Cancel only
    expect(getWhisperSelectorAction(MODELS[1], ACTIVE_BASE_STATUS, true)).toEqual({
      primaryAction: "cancel",
      canDelete: false,
      isInspectedActive: false,
      isInspectedDownloaded: false,
    });
  });
});
