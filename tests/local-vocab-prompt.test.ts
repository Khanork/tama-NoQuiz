import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildScenarioPrompt,
  isLocalToolsEnabled,
  sendMessageWithTools,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  setLocalToolsEnabled,
  shouldUseToolCalling,
} from "@/services/claude";
import type { Scenario } from "@/types";
import { installMockBrowserStorage } from "./helpers/browser-env";

const SAMPLE_SCENARIO: Scenario = {
  id: "cafe",
  title: "At a Cafe",
  title_ja: "カフェで注文",
  description: "Order a drink at a Tokyo cafe.",
  setting: "A neighborhood cafe in Tokyo.",
  character_role: "Friendly cafe clerk.",
  objectives: ["Order a drink", "Ask for the total"],
};

describe("local tool calling guard & direct SRS vocab injection", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("disables tool calling by default for local models while keeping it enabled for cloud providers", () => {
    installMockBrowserStorage();
    expect(isLocalToolsEnabled()).toBe(false);
    expect(shouldUseToolCalling("local")).toBe(false);
    expect(shouldUseToolCalling("anthropic")).toBe(true);
    expect(shouldUseToolCalling("openrouter")).toBe(true);

    setLocalToolsEnabled(true);
    expect(isLocalToolsEnabled()).toBe(true);
    expect(shouldUseToolCalling("local")).toBe(true);
  });

  it("injects at most 2 due SRS vocab words into prompt and omits TOOLS instructions when tool calling is off", () => {
    installMockBrowserStorage();
    setLLMProvider("local");

    const prompt = buildScenarioPrompt(
      SAMPLE_SCENARIO,
      "N4",
      false,
      "Continue in character.",
      "natural",
      undefined,
      true,
      {
        useToolCalling: false,
        dueVocab: [
          { word: "予約", reading: "よやく", meaning: "reservation" },
          { word: "温める", reading: "あたためる", meaning: "to warm up" },
          { word: "会計", reading: "かいけい", meaning: "bill / checkout" },
        ],
      }
    );

    expect(prompt).not.toContain("get_due_vocabulary");
    expect(prompt).not.toContain("TOOLS:");
    expect(prompt).toContain("REVIEW VOCABULARY (optional):");
    expect(prompt).toContain("- 予約 (よやく) — reservation");
    expect(prompt).toContain("- 温める (あたためる) — to warm up");
    expect(prompt).not.toContain("会計");
  });

  it("omits both TOOLS and REVIEW VOCABULARY blocks when local tools are off and no words are due", () => {
    installMockBrowserStorage();
    setLLMProvider("local");

    const prompt = buildScenarioPrompt(
      SAMPLE_SCENARIO,
      "N5",
      false,
      "Continue.",
      "natural",
      undefined,
      true,
      { useToolCalling: false, dueVocab: [] }
    );

    expect(prompt).not.toContain("TOOLS:");
    expect(prompt).not.toContain("REVIEW VOCABULARY");
  });

  it("does not send tools in request body for local models unless explicitly enabled", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "いらっしゃいませ！" },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    await sendMessageWithTools([], "You are a cafe clerk.", { trackVocabularyUsage: false });
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(firstBody.tools).toBeUndefined();

    setLocalToolsEnabled(true);
    await sendMessageWithTools([], "You are a cafe clerk.", { trackVocabularyUsage: false });
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(Array.isArray(secondBody.tools)).toBe(true);
    expect(secondBody.tools.length).toBeGreaterThan(0);
  });
});
