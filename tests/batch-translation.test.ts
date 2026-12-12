import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseBatchTranslationsPayload,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  translateJapaneseTextsBatch,
} from "@/services/claude";
import { installMockBrowserStorage } from "./helpers/browser-env";

function makeLocalChatJsonResponse(content: string) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: "assistant", content } }],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("translateJapaneseTextsBatch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("parses valid batch JSON and rejects mismatched lengths or blank items", () => {
    expect(
      parseBatchTranslationsPayload('{"translations":["Hello","Goodbye"]}', 2)
    ).toEqual(["Hello", "Goodbye"]);
    expect(
      parseBatchTranslationsPayload('{"translations":["Hello"]}', 2)
    ).toBeNull();
    expect(
      parseBatchTranslationsPayload('{"translations":["Hello","   "]}', 2)
    ).toBeNull();
    expect(parseBatchTranslationsPayload("not json", 2)).toBeNull();
  });

  it("translates multiple lines in a single structured JSON request", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchMock = vi.fn().mockResolvedValueOnce(
      makeLocalChatJsonResponse(
        JSON.stringify({
          translations: ["Excuse me.", "One iced coffee, please.", "Thank you."],
        })
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const results = await translateJapaneseTextsBatch(
      ["すみません。", "アイスコーヒーをひとつください。", "ありがとうございます。"],
      "en"
    );

    expect(results).toEqual([
      "Excuse me.",
      "One iced coffee, please.",
      "Thank you.",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body.temperature).toBe(0);
    expect(body.response_format).toBeDefined();
  });

  it("falls back sequentially when the model returns misaligned JSON", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchMock = vi
      .fn()
      // Batch attempt returns wrong length
      .mockResolvedValueOnce(makeLocalChatJsonResponse('{"translations":["Only one"]}'))
      // Sequential fallback calls
      .mockResolvedValueOnce(makeLocalChatJsonResponse("Line one"))
      .mockResolvedValueOnce(makeLocalChatJsonResponse("Line two"));
    vi.stubGlobal("fetch", fetchMock);

    const results = await translateJapaneseTextsBatch(["一行目", "二行目"], "en");
    expect(results).toEqual(["Line one", "Line two"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("fails fast on HTTP errors without issuing per-line fallback requests", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchMock = vi.fn().mockResolvedValue(
      new Response("Unauthorized", { status: 401, statusText: "Unauthorized" })
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      translateJapaneseTextsBatch(["こんにちは", "さようなら"], "en")
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
