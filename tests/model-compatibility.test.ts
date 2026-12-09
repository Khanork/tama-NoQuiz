import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearModelCompatibilityPreferences,
  getLowestSupportedReasoningEffort,
  getOpenRouterModelCapabilities,
  getReasoningPreference,
  isAutomaticModelRecoveryEnabled,
  setAutomaticModelRecoveryEnabled,
  setReasoningPreference,
  supportsOpenRouterParameter,
} from "@/services/model-compatibility";
import { installMockBrowserStorage } from "./helpers/browser-env";

describe("model-compatibility.ts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("persists and resets reasoning and automatic model recovery preferences", () => {
    const { dispatchedEvents } = installMockBrowserStorage();

    expect(getReasoningPreference()).toBe("auto");
    expect(isAutomaticModelRecoveryEnabled()).toBe(true);

    setReasoningPreference("medium");
    setAutomaticModelRecoveryEnabled(false);
    expect(getReasoningPreference()).toBe("medium");
    expect(isAutomaticModelRecoveryEnabled()).toBe(false);
    expect(dispatchedEvents.filter((e) => e === "tama-config-changed")).toHaveLength(2);

    clearModelCompatibilityPreferences();
    expect(getReasoningPreference()).toBe("auto");
    expect(isAutomaticModelRecoveryEnabled()).toBe(true);
  });

  it("never picks 'none' as lowest supported reasoning effort for mandatory-reasoning models", () => {
    expect(
      getLowestSupportedReasoningEffort({
        id: "provider/model",
        name: "Model",
        supportedParameters: ["reasoning"],
        reasoning: {
          supportedEfforts: ["none", "low", "high"],
          mandatory: true,
        },
      })
    ).toBe("low");

    expect(getLowestSupportedReasoningEffort(undefined)).toBe("minimal");
  });

  it("fetches, parses, and caches OpenRouter model capabilities", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      text: async () =>
        JSON.stringify({
          data: {
            id: "test-org/model-a",
            name: "Model A",
            context_length: 128000,
            supported_parameters: ["tools", "reasoning"],
            top_provider: { max_completion_tokens: 8192 },
            reasoning: {
              supported_efforts: ["minimal", "medium", "high"],
              default_effort: "medium",
              mandatory: false,
            },
          },
        }),
    } as Response);

    const first = await getOpenRouterModelCapabilities("test-org/model-a");
    const second = await getOpenRouterModelCapabilities("test-org/model-a");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
    expect(first.contextLength).toBe(128000);
    expect(first.maxCompletionTokens).toBe(8192);
    expect(supportsOpenRouterParameter(first, "tools")).toBe(true);
    expect(supportsOpenRouterParameter(first, "response_format")).toBe(false);

    await expect(getOpenRouterModelCapabilities("not-a-valid-id")).rejects.toThrow(
      /author\/model/i
    );
  });
});
