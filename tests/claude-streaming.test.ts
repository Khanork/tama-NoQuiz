import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isAbortError,
  setApiKey,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  streamMessage,
  streamMessageWithTools,
} from "@/services/claude";
import { installMockBrowserStorage } from "./helpers/browser-env";

function makeSSEStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe("claude.ts SSE streaming", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("streams OpenAI-compatible SSE deltas from local Ollama and emits Japanese sentences incrementally", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    // Deliberately split one SSE line across two chunks to verify buffering.
    const sseChunks = [
      'data: {"choices":[{"delta":{"content":"漫画が趣味"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"なんですね。"}}]}\n\ndata: {"choi',
      'ces":[{"delta":{"content":"私も好きです！"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"どんなお話ですか"}}]}\n\n',
      "data: [DONE]\n\n",
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(makeSSEStream(sseChunks), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );

    const deltas: string[] = [];
    const sentences: string[] = [];

    const full = await streamMessage(
      [{ id: "u1", role: "user", content: "趣味は漫画です", timestamp: "2026-01-01T00:00:00Z" }],
      "Friendly Japanese friend.",
      {
        onDelta: (delta) => deltas.push(delta),
        onSentence: (sentence) => sentences.push(sentence),
      }
    );

    expect(full).toBe("漫画が趣味なんですね。私も好きです！どんなお話ですか");
    expect(deltas).toEqual(["漫画が趣味", "なんですね。", "私も好きです！", "どんなお話ですか"]);
    expect(sentences).toEqual([
      "漫画が趣味なんですね。",
      "私も好きです！",
      "どんなお話ですか",
    ]);

    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(sentBody.stream).toBe(true);
    expect(sentBody.reasoning_effort).toBe("none");
    expect(sentBody.temperature).toBe(0.7);
  });

  it("streams Anthropic SSE events and splits Japanese sentences cleanly", async () => {
    installMockBrowserStorage();
    setLLMProvider("anthropic");
    setApiKey("sk-ant-test-key");

    const sseChunks = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"いらっしゃいませ。"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ご注文は？"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    ];

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(makeSSEStream(sseChunks), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );

    const sentences: string[] = [];
    const full = await streamMessage([], "Cafe staff.", {
      onSentence: (s) => sentences.push(s),
    });

    expect(full).toBe("いらっしゃいませ。ご注文は？");
    expect(sentences).toEqual(["いらっしゃいませ。", "ご注文は？"]);
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(sentBody.stream).toBe(true);
  });

  it("aborts cleanly via AbortController without wrapping AbortError", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const controller = new AbortController();
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          encoder.encode('data: {"choices":[{"delta":{"content":"最初の文です。"}}]}\n\n')
        );
      },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      })
    );

    const sentences: string[] = [];
    let caught: unknown;
    try {
      await streamMessage([], "Tutor", {
        signal: controller.signal,
        onSentence: (sentence) => {
          sentences.push(sentence);
          controller.abort();
        },
      });
    } catch (err) {
      caught = err;
    }

    expect(sentences).toEqual(["最初の文です。"]);
    expect(isAbortError(caught)).toBe(true);
  });

  it("streams directly without tools in streamMessageWithTools for local models by default", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        makeSSEStream([
          'data: {"choices":[{"delta":{"content":"こんにちは！"}}]}\n\n',
          "data: [DONE]\n\n",
        ]),
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      )
    );

    const sentences: string[] = [];
    const reply = await streamMessageWithTools([], "Cafe clerk.", {
      trackVocabularyUsage: false,
      onSentence: (s) => sentences.push(s),
    });

    expect(reply).toBe("こんにちは！");
    expect(sentences).toEqual(["こんにちは！"]);
    const sentBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(sentBody.stream).toBe(true);
    expect(sentBody.tools).toBeUndefined();
  });
});
