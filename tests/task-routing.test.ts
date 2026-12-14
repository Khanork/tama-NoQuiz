import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ANTHROPIC_MODEL,
  clearTaskModelRouting,
  generateFeedback,
  getTaskModelRouting,
  isProviderConfigured,
  resolveTaskTarget,
  sendMessage,
  setApiKey,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  setOpenRouterApiKey,
  setOpenRouterModel,
  setTaskModelOverride,
  setTaskModelRouting,
} from "@/services/claude";
import { installMockBrowserStorage } from "./helpers/browser-env";

describe("task-based hybrid model routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("falls back to the main provider when no task override is set", () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalModel("gemma4:e2b");

    expect(resolveTaskTarget("chat")).toEqual({ provider: "local", model: "gemma4:e2b" });
    expect(resolveTaskTarget("feedback")).toEqual({ provider: "local", model: "gemma4:e2b" });
    expect(resolveTaskTarget("sensei")).toEqual({ provider: "local", model: "gemma4:e2b" });
  });

  it("routes chat to local and feedback/sensei to cloud providers with optional per-task model overrides", () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");
    setOpenRouterApiKey("sk-or-test");
    setOpenRouterModel("anthropic/claude-sonnet-4-6");
    setApiKey("sk-ant-test");

    setTaskModelOverride("feedback", {
      provider: "openrouter",
      model: "anthropic/claude-haiku-4.5",
    });
    setTaskModelOverride("sensei", { provider: "anthropic" });

    expect(resolveTaskTarget("chat")).toEqual({ provider: "local", model: "gemma4:e2b" });
    expect(resolveTaskTarget("feedback")).toEqual({
      provider: "openrouter",
      model: "anthropic/claude-haiku-4.5",
    });
    expect(resolveTaskTarget("sensei")).toEqual({
      provider: "anthropic",
      model: DEFAULT_ANTHROPIC_MODEL,
    });
    expect(isProviderConfigured("local")).toBe(true);
    expect(isProviderConfigured("openrouter")).toBe(true);
    expect(isProviderConfigured("anthropic")).toBe(true);

    setTaskModelOverride("feedback", null);
    expect(getTaskModelRouting()).toEqual({ sensei: { provider: "anthropic" } });

    clearTaskModelRouting();
    expect(getTaskModelRouting()).toEqual({});
  });

  it("dispatches chat requests to Ollama and feedback requests to Anthropic in hybrid mode", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");
    setApiKey("sk-ant-secret");
    setTaskModelRouting({
      feedback: { provider: "anthropic", model: "claude-haiku-4-5" },
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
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
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 20 },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  grammar_points: [],
                  vocabulary: [],
                  fluency_notes: ["Great job"],
                  summary: {
                    topics_covered: ["cafe"],
                    performance_rating: "good",
                    next_session_hint: "Try ordering dessert next time",
                  },
                }),
              },
            ],
          }),
      } as Response);

    const chatReply = await sendMessage(
      [{ id: "u1", role: "user", content: "こんにちは", timestamp: "2026-01-01T00:00:00Z" }],
      "Cafe clerk"
    );
    expect(chatReply).toBe("いらっしゃいませ！");
    expect(String(fetchSpy.mock.calls[0][0])).toBe("http://127.0.0.1:11434/v1/chat/completions");

    const fbRaw = await generateFeedback(
      [
        { id: "u1", role: "user", content: "アイスコーヒーください", timestamp: "2026-01-01T00:00:00Z" },
        { id: "a1", role: "assistant", content: "かしこまりました。", timestamp: "2026-01-01T00:00:05Z" },
      ],
      { title: "At a Cafe", description: "Order a drink" }
    );
    expect(fbRaw).toContain("performance_rating");
    expect(String(fetchSpy.mock.calls[1][0])).toBe("https://api.anthropic.com/v1/messages");
    const anthropicBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(anthropicBody.model).toBe("claude-haiku-4-5");
    expect(anthropicBody.temperature).toBe(0);
  });

  it("ignores corrupt task routing JSON and drops legacy quiz overrides from localStorage safely", () => {
    installMockBrowserStorage();
    localStorage.setItem("tama_task_model_routing", "{broken-json");
    expect(getTaskModelRouting()).toEqual({});

    localStorage.setItem(
      "tama_task_model_routing",
      JSON.stringify({
        feedback: { provider: "anthropic" },
        quiz: { provider: "openrouter", model: "anthropic/claude-sonnet-4.5" },
      })
    );
    expect(getTaskModelRouting()).toEqual({
      feedback: { provider: "anthropic" },
    });
  });
});
