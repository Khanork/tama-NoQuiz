import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCAL_MODEL,
  TASK_TEMPERATURES,
  buildOpenAICompatibleRequestBody,
  sendMessage,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  translateJapaneseText,
} from "@/services/claude";
import { setReasoningPreference } from "@/services/model-compatibility";
import { installMockBrowserStorage } from "./helpers/browser-env";

const SAMPLE_SCHEMA = {
  name: "sample_schema",
  schema: {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  },
};

describe("claude.ts local /v1 protocol parameters", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults local model to gemma4:e2b", () => {
    expect(DEFAULT_LOCAL_MODEL).toBe("gemma4:e2b");
  });

  it("sends response_format, reasoning_effort='none', and temperature=0 for local structured requests", () => {
    installMockBrowserStorage();

    const body = buildOpenAICompatibleRequestBody(
      {
        label: "Local model",
        url: "http://127.0.0.1:11434/v1/chat/completions",
        model: "gemma4:e2b",
        apiKey: null,
      },
      [
        { role: "system", content: "Return JSON." },
        { role: "user", content: "hi" },
      ],
      {
        maxTokens: 1500,
        requestKind: "structured",
        responseSchema: SAMPLE_SCHEMA,
      },
      "none"
    );

    expect(body.temperature).toBe(TASK_TEMPERATURES.structured);
    expect(body.reasoning_effort).toBe("none");
    expect(body.reasoning).toBeUndefined();
    expect(body.provider).toBeUndefined();
    expect(body.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "sample_schema",
        strict: true,
        schema: SAMPLE_SCHEMA.schema,
      },
    });
  });

  it("respects manual reasoningPreference via reasoning_effort for local models and reasoning object for OpenRouter", () => {
    installMockBrowserStorage();
    setReasoningPreference("low");

    const localBody = buildOpenAICompatibleRequestBody(
      {
        label: "Local model",
        url: "http://127.0.0.1:11434/v1/chat/completions",
        model: "gemma4:e2b",
        apiKey: null,
      },
      [{ role: "user", content: "こんにちは" }],
      { requestKind: "conversation" },
      "none"
    );
    expect(localBody.reasoning_effort).toBe("low");
    expect(localBody.reasoning).toBeUndefined();
    expect(localBody.temperature).toBe(TASK_TEMPERATURES.conversation);

    const openRouterBody = buildOpenAICompatibleRequestBody(
      {
        label: "OpenRouter",
        url: "https://openrouter.ai/api/v1/chat/completions",
        model: "anthropic/claude-sonnet-4-6",
        apiKey: "sk-or-test",
        capabilities: {
          id: "anthropic/claude-sonnet-4-6",
          name: "Claude Sonnet",
          supportedParameters: ["reasoning", "structured_outputs", "temperature"],
          reasoning: { supportedEfforts: ["none", "low", "high"], mandatory: false },
        },
      },
      [{ role: "user", content: "hi" }],
      { requestKind: "structured", responseSchema: SAMPLE_SCHEMA },
      "none"
    );
    expect(openRouterBody.reasoning).toEqual({ effort: "low", exclude: true });
    expect(openRouterBody.reasoning_effort).toBeUndefined();
    expect(openRouterBody.provider).toEqual({ require_parameters: true });
    expect(openRouterBody.temperature).toBe(0);
  });

  it("omits temperature for OpenRouter models whose metadata does not support temperature", () => {
    installMockBrowserStorage();

    const body = buildOpenAICompatibleRequestBody(
      {
        label: "OpenRouter",
        url: "https://openrouter.ai/api/v1/chat/completions",
        model: "openai/o3-mini",
        apiKey: "sk-or-test",
        capabilities: {
          id: "openai/o3-mini",
          name: "o3-mini",
          supportedParameters: ["reasoning", "structured_outputs"],
        },
      },
      [{ role: "user", content: "hi" }],
      { requestKind: "conversation" },
      "none"
    );

    expect(body.temperature).toBeUndefined();
  });

  it("falls back without optional parameters when a local server returns HTTP 400", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        statusText: "Bad Request",
        text: async () => JSON.stringify({ error: "unsupported field reasoning_effort" }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "こんにちは！" },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response);

    const reply = await sendMessage(
      [{ id: "m1", role: "user", content: "こんにちは", timestamp: "2026-01-01T00:00:00Z" }],
      "You are a Japanese tutor."
    );

    expect(reply).toBe("こんにちは！");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(firstBody.reasoning_effort).toBe("none");
    expect(firstBody.temperature).toBe(0.7);
    expect(secondBody.reasoning_effort).toBeUndefined();
    expect(secondBody.temperature).toBeUndefined();
  });

  it("uses low temperature (0.2) for translation requests", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "Good morning." },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    const translated = await translateJapaneseText("おはようございます。", "en");
    expect(translated).toBe("Good morning.");
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(sentBody.temperature).toBe(TASK_TEMPERATURES.translation);
  });
});
