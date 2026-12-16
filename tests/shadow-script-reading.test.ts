import { afterEach, describe, expect, it, vi } from "vitest";
import { installMockBrowserStorage } from "./helpers/browser-env";

const mockJapaneseToHiragana = vi.fn<(text: string) => Promise<string>>();
const mockIsTauriRuntime = vi.fn<() => boolean>();

vi.mock("@/services/japanese", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/japanese")>();
  return {
    ...actual,
    isTauriRuntime: () => mockIsTauriRuntime(),
    japaneseToHiragana: (text: string) => mockJapaneseToHiragana(text),
  };
});

import {
  generateShadowScript,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
} from "@/services/claude";
import type { Scenario } from "@/types";

const SAMPLE_SCENARIO: Scenario = {
  id: "cafe",
  title: "At a Cafe",
  title_ja: "カフェで注文",
  description: "Order a drink at a Tokyo cafe.",
  setting: "A neighborhood cafe in Tokyo.",
  character_role: "Friendly cafe clerk.",
  objectives: ["Order a drink", "Mention JLPT N5 study"],
};

describe("generateShadowScript offline Lindera reading hydration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mockJapaneseToHiragana.mockReset();
    mockIsTauriRuntime.mockReset();
  });

  it("omits reading from LLM prompt/schema and hydrates readings offline via japaneseToHiragana", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    mockIsTauriRuntime.mockReturnValue(true);
    mockJapaneseToHiragana.mockImplementation(async (text: string) => {
      const map: Record<string, string> = {
        "いらっしゃいませ。ご注文は？": "いらっしゃいませ。ごちゅうもんは？",
        "N5の試験のために日本語を勉強しています。": "N5のしけんのためににほんごをべんきょうしています。",
      };
      return map[text] ?? text;
    });

    const llmJson = JSON.stringify({
      turns: [
        { speaker: "assistant", speaker_label: "店員", text: "いらっしゃいませ。ご注文は？" },
        { speaker: "user", speaker_label: "あなた", text: "N5の試験のために日本語を勉強しています。" },
      ],
      focus_phrases: ["ご注文は", "試験のため", "勉強しています"],
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: llmJson },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    const script = await generateShadowScript(SAMPLE_SCENARIO, "N5", "short");

    // Verify LLM prompt did NOT ask the model to generate "reading"
    const requestBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    const systemMsg = requestBody.messages.find((m: { role: string }) => m.role === "system");
    expect(systemMsg?.content).not.toContain('"reading"');
    const turnSchemaProps =
      requestBody.response_format?.json_schema?.schema?.properties?.turns?.items?.properties;
    if (turnSchemaProps) {
      expect(turnSchemaProps.reading).toBeUndefined();
    }

    // Verify offline Lindera helper was called for each turn and preserved "N5"
    expect(mockJapaneseToHiragana).toHaveBeenCalledTimes(2);
    expect(script.turns).toHaveLength(2);
    expect(script.turns[0].reading).toBe("いらっしゃいませ。ごちゅうもんは？");
    expect(script.turns[1].reading).toBe("N5のしけんのためににほんごをべんきょうしています。");
  });

  it("falls back safely to turn text when outside Tauri or when japaneseToHiragana throws", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    mockIsTauriRuntime.mockReturnValue(true);
    mockJapaneseToHiragana.mockRejectedValue(new Error("Lindera unavailable"));

    const llmJson = JSON.stringify({
      turns: [
        { speaker: "assistant", speaker_label: "店員", text: "いらっしゃいませ。" },
        { speaker: "user", speaker_label: "あなた", text: "コーヒーをお願いします。" },
      ],
      focus_phrases: ["お願いします"],
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: llmJson },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    const script = await generateShadowScript(SAMPLE_SCENARIO, "N5", "short");
    expect(script.turns[0].reading).toBe("いらっしゃいませ。");
    expect(script.turns[1].reading).toBe("コーヒーをお願いします。");
  });
});
