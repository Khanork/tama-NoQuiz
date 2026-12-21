import { speak } from "@/services/tts";

/**
 * Play reference pronunciation audio for accent practice without user
 * pitch/intonation tuning (still honoring global speech speed).
 */
export async function playReferenceAccentAudio(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed) return;
  await speak(trimmed, { useVoiceTuning: false });
}
