import type { Message, OngoingChat } from "@/types";

/**
 * Returns the subset of stored messages in an ongoing chat that have not yet
 * been included in a feedback snapshot, safely handling compacted message arrays
 * where `totalMessages > messages.length` as well as zero pending messages.
 */
export function getPendingOngoingChatMessages(
  chat: Pick<OngoingChat, "messages" | "totalMessages" | "lastFeedbackAtTotal">
): Message[] {
  const newMessageCount = Math.max(
    0,
    chat.totalMessages - (chat.lastFeedbackAtTotal ?? 0)
  );
  if (newMessageCount === 0 || chat.messages.length === 0) {
    return [];
  }
  return chat.messages.slice(-Math.min(newMessageCount, chat.messages.length));
}
