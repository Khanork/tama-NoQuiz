/**
 * Minimal cross-runtime Server-Sent Events (SSE) stream parser.
 * Supports both standard blank-line-delimited SSE (Anthropic, OpenRouter, Ollama)
 * and newline-delimited OpenAI `data: {...}` chunks.
 */

export interface SSEEvent {
  event?: string;
  data: string;
}

export function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  return false;
}

export async function consumeSSEStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: SSEEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");

  let buffer = "";
  let currentEvent: string | undefined;
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = undefined;
      return;
    }
    const payload = dataLines.join("\n");
    const eventName = currentEvent;
    currentEvent = undefined;
    dataLines = [];
    onEvent({ event: eventName, data: payload });
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line.startsWith("event:")) {
      if (dataLines.length > 0) {
        flushEvent();
      }
      currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith("data:")) {
      const value = line.slice(5).trimStart();
      // Handle OpenAI-compatible servers that omit blank lines between JSON data lines.
      if (
        !currentEvent &&
        dataLines.length > 0 &&
        (value === "[DONE]" || (value.startsWith("{") && dataLines[0].startsWith("{")))
      ) {
        flushEvent();
      }
      dataLines.push(value);
    }
  };

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }

      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        processLine(line);
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split("\n")) {
        processLine(line);
      }
    }
    flushEvent();
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}
