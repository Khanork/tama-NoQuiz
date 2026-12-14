import { format } from "date-fns";
import { getFlashcardReviewSessions, getOngoingChats, getSessions } from "@/services/storage";

function addActivityCount(counts: Map<string, number>, rawDate: string | undefined): void {
  if (!rawDate) {
    return;
  }

  const date = new Date(rawDate);
  if (Number.isNaN(date.getTime())) {
    return;
  }

  const key = format(date, "yyyy-MM-dd");
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export async function getStudyActivityCountsByDate(): Promise<Map<string, number>> {
  const [sessions, flashcardReviews, ongoingChats] = await Promise.all([
    getSessions(),
    getFlashcardReviewSessions(),
    getOngoingChats(),
  ]);

  const counts = new Map<string, number>();

  for (const session of sessions) {
    addActivityCount(counts, session.date);
  }

  for (const review of flashcardReviews) {
    addActivityCount(counts, review.date);
  }

  for (const chat of ongoingChats) {
    if (chat.totalMessages > 0 || chat.messages.length > 0) {
      addActivityCount(counts, chat.lastActiveAt);
    }
  }

  return counts;
}
