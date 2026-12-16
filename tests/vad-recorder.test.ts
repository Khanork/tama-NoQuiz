import { describe, expect, it, vi } from "vitest";
import { registerListenersSafely } from "@/hooks/useVADRecorder";

describe("useVADRecorder listener lifecycle safety", () => {
  it("cleans up all registered listeners if component unmounts mid-listen()", async () => {
    const unlistenCalls: string[] = [];
    let stale = false;

    const listenMock = vi.fn(async (eventName: string) => {
      if (eventName === "voice-speech-end") {
        // Simulate unmount arriving while awaiting the 2nd listener
        stale = true;
      }
      return () => {
        unlistenCalls.push(eventName);
      };
    });

    const result = await registerListenersSafely(
      [
        { event: "voice-speech-start", handler: () => {} },
        { event: "voice-speech-end", handler: () => {} },
        { event: "voice-transcription", handler: () => {} },
      ],
      listenMock,
      () => stale
    );

    expect(result).toBeNull();
    // Both the 1st listener and the just-resolved 2nd listener must be cleaned up,
    // and the 3rd listener must never be registered.
    expect(listenMock).toHaveBeenCalledTimes(2);
    expect(unlistenCalls.sort()).toEqual(["voice-speech-end", "voice-speech-start"]);
  });

  it("cleans up previously registered listeners when a subsequent listen() rejects", async () => {
    const unlistenFirst = vi.fn();
    const listenMock = vi.fn(async (eventName: string) => {
      if (eventName === "voice-speech-end") {
        throw new Error("Tauri event bus unavailable");
      }
      return unlistenFirst;
    });

    await expect(
      registerListenersSafely(
        [
          { event: "voice-speech-start", handler: () => {} },
          { event: "voice-speech-end", handler: () => {} },
        ],
        listenMock,
        () => false
      )
    ).rejects.toThrow("Tauri event bus unavailable");

    expect(unlistenFirst).toHaveBeenCalledTimes(1);
  });

  it("returns all unlisteners when session remains active", async () => {
    const unlisteners = [vi.fn(), vi.fn()];
    let idx = 0;
    const listenMock = vi.fn(async () => unlisteners[idx++]);

    const result = await registerListenersSafely(
      [
        { event: "voice-speech-start", handler: () => {} },
        { event: "voice-error", handler: () => {} },
      ],
      listenMock,
      () => false
    );

    expect(result).toHaveLength(2);
    expect(unlisteners[0]).not.toHaveBeenCalled();
    expect(unlisteners[1]).not.toHaveBeenCalled();
  });
});
