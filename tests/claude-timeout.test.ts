import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeError,
  LOCAL_MODELS_TIMEOUT_MS,
  NON_STREAMING_TIMEOUT_MS,
  listLocalModels,
  sendMessage,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
} from "@/services/claude";
import {
  OPENROUTER_CAPABILITIES_TIMEOUT_MS,
  getOpenRouterModelCapabilities,
} from "@/services/model-compatibility";
import { installMockBrowserStorage } from "./helpers/browser-env";

const secretStore = new Map<string, string>();
vi.mock("@/services/secrets", () => ({
  getCachedSecret: (key: string) => secretStore.get(key) ?? null,
  saveSecret: async (key: string, value: string) => {
    secretStore.set(key, value);
  },
  deleteSecret: async (key: string) => {
    secretStore.delete(key);
  },
  resetSecretsForTests: () => {
    secretStore.clear();
  },
}));

function makeHangingFetch() {
  return vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => {
          reject(new DOMException("Aborted", "AbortError"));
        },
        { once: true }
      );
    });
  });
}

describe("Fetch timeouts & Anthropic invalid JSON log safety", () => {
  afterEach(() => {
    secretStore.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("times out listLocalModels after LOCAL_MODELS_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    makeHangingFetch();

    const promise = listLocalModels("http://127.0.0.1:11434/v1", null);
    const assertion = expect(promise).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(LOCAL_MODELS_TIMEOUT_MS + 50);
    await assertion;
  });

  it("times out non-streaming sendMessage after NON_STREAMING_TIMEOUT_MS", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    vi.useFakeTimers();
    makeHangingFetch();

    const promise = sendMessage(
      [{ id: "1", role: "user", content: "こんにちは", timestamp: "" }],
      "system"
    );
    const assertion = expect(promise).rejects.toThrow(ClaudeError);
    await vi.advanceTimersByTimeAsync(NON_STREAMING_TIMEOUT_MS + 50);
    await assertion;
  });

  it("times out getOpenRouterModelCapabilities after OPENROUTER_CAPABILITIES_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    makeHangingFetch();

    const promise = getOpenRouterModelCapabilities("anthropic/claude-timeout-test", {
      forceRefresh: true,
    });
    const assertion = expect(promise).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(OPENROUTER_CAPABILITIES_TIMEOUT_MS + 50);
    await assertion;
  });

  it("does not log raw responseText when Anthropic returns invalid JSON", async () => {
    installMockBrowserStorage();
    setLLMProvider("anthropic");
    secretStore.set("anthropic_api_key", "test-key");

    const sensitivePayload = "SENSITIVE_RAW_RESPONSE_BODY_DO_NOT_LOG";
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => sensitivePayload,
    } as Response);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      sendMessage([{ id: "1", role: "user", content: "hello", timestamp: "" }], "system")
    ).rejects.toThrow(/invalid JSON/i);

    const allLogged = errorSpy.mock.calls.flat().map((arg) => JSON.stringify(arg)).join(" ");
    expect(allLogged).not.toContain(sensitivePayload);
    expect(allLogged).toContain(String(sensitivePayload.length));
  });
});
