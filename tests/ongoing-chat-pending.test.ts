import { describe, expect, it } from "vitest";
import { getPendingOngoingChatMessages } from "@/lib/ongoing-chat-pending";
import type { Message } from "@/types";

function makeMessages(count: number, startId = 1): Message[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `m-${startId + idx}`,
    role: idx % 2 === 0 ? "user" : "assistant",
    content: `msg ${startId + idx}`,
    timestamp: "2026-01-01T00:00:00.000Z",
  }));
}

describe("getPendingOngoingChatMessages", () => {
  it("returns unreviewed tail messages for an uncompacted chat", () => {
    const messages = makeMessages(6);
    const pending = getPendingOngoingChatMessages({
      messages,
      totalMessages: 6,
      lastFeedbackAtTotal: 4,
    });
    expect(pending.map((m) => m.id)).toEqual(["m-5", "m-6"]);
  });

  it("returns empty array when no new messages exist (guards against slice(-0))", () => {
    const messages = makeMessages(6);
    const pending = getPendingOngoingChatMessages({
      messages,
      totalMessages: 6,
      lastFeedbackAtTotal: 6,
    });
    expect(pending).toEqual([]);
  });

  it("returns pending messages after ongoing chat compaction", () => {
    // 40 total messages historically, compacted down to the last 12 messages (m-29..m-40)
    const messages = makeMessages(12, 29);
    const pending = getPendingOngoingChatMessages({
      messages,
      totalMessages: 40,
      lastFeedbackAtTotal: 36,
    });
    expect(pending.map((m) => m.id)).toEqual(["m-37", "m-38", "m-39", "m-40"]);
  });

  it("caps returned messages to kept buffer when newMessageCount exceeds messages.length", () => {
    const messages = makeMessages(12, 29);
    const pending = getPendingOngoingChatMessages({
      messages,
      totalMessages: 40,
      lastFeedbackAtTotal: 10,
    });
    expect(pending).toHaveLength(12);
    expect(pending[0].id).toBe("m-29");
    expect(pending[11].id).toBe("m-40");
  });

  it("returns empty array when lastFeedbackAtTotal exceeds totalMessages", () => {
    const messages = makeMessages(4);
    expect(
      getPendingOngoingChatMessages({
        messages,
        totalMessages: 4,
        lastFeedbackAtTotal: 10,
      })
    ).toEqual([]);
  });
});
