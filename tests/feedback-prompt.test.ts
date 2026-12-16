import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getFeedbackLanguage,
  resolveFeedbackLanguage,
  setFeedbackLanguage,
} from "@/services/app-config";
import {
  buildFeedbackUserPrompt,
  formatFeedbackTranscript,
  generateFeedback,
  getTranslationTargetLanguage,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
} from "@/services/claude";
import { installMockBrowserStorage } from "./helpers/browser-env";

describe("Feedback language config & prompt quality", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults feedbackLanguage to auto, persists selection, and resolves target language", () => {
    installMockBrowserStorage();
    expect(getFeedbackLanguage()).toBe("auto");
    expect(resolveFeedbackLanguage("en")).toBe("en");
    expect(resolveFeedbackLanguage("es")).toBe("es");

    setFeedbackLanguage("vi");
    expect(getFeedbackLanguage()).toBe("vi");
    expect(resolveFeedbackLanguage("en")).toBe("vi");
    expect(getTranslationTargetLanguage("vi")).toBe("Vietnamese");
    expect(getTranslationTargetLanguage("es")).toBe("Spanish");
    expect(getTranslationTargetLanguage("en")).toBe("English");
  });

  it("annotates low-confidence user turns in transcript and never leaks rawAsrTranscript", () => {
    const messages = [
      {
        id: "m1",
        role: "assistant" as const,
        content: "週末は何をしましたか？",
        timestamp: "2026-01-01T00:00:00Z",
      },
      {
        id: "m2",
        role: "user" as const,
        content: "友達と映画を見ました。",
        timestamp: "2026-01-01T00:00:05Z",
        rawAsrTranscript: "SECRET_RAW_ASR_TEXT_SHOULD_NEVER_APPEAR",
        asrConfidence: {
          avgLogprob: -0.9,
          minTokenProb: 0.2,
          noSpeechProb: 0.05,
          lowConfidence: true,
          lowConfidenceSpans: [{ text: "映画", prob: 0.25 }],
        },
      },
      {
        id: "m3",
        role: "user" as const,
        content: "とても面白かったです。",
        timestamp: "2026-01-01T00:00:10Z",
        asrConfidence: {
          avgLogprob: -0.1,
          minTokenProb: 0.9,
          noSpeechProb: 0.01,
          lowConfidence: false,
          lowConfidenceSpans: [],
        },
      },
    ];

    const transcript = formatFeedbackTranscript(messages);
    expect(transcript).toContain("[Student]: 友達と映画を見ました。 [LOW_ASR_CONFIDENCE: 映画]");
    expect(transcript).not.toContain("SECRET_RAW_ASR_TEXT_SHOULD_NEVER_APPEAR");
    expect(transcript).toContain("[Student]: とても面白かったです。");
    expect(transcript).not.toContain("とても面白かったです。 [LOW_ASR_CONFIDENCE");
  });

  it("enforces copula/particle terminology, anti-hallucination, ASR rule, and Vietnamese output", () => {
    installMockBrowserStorage();
    const prompt = buildFeedbackUserPrompt(
      [
        {
          id: "u1",
          role: "user",
          content: "天気がいいです。",
          timestamp: "2026-01-01T00:00:00Z",
        },
      ],
      { title: "Small talk", description: "Chat about the weather" },
      "en",
      "vi"
    );

    expect(prompt).toContain("copula / auxiliary verb");
    expect(prompt).toContain("Never refer to です or だ as a particle");
    expect(prompt).toContain("Do NOT invent mistakes");
    expect(prompt).toContain("[LOW_ASR_CONFIDENCE:");
    expect(prompt).toContain("possible_asr_error");
    expect(prompt).toContain("Vietnamese");
    expect(prompt).toContain("tiếng Việt tự nhiên");
    // Ensure we never claim a short list of particles is exhaustive ("only は, が...")
    expect(prompt).not.toMatch(/only\s+は/i);
  });

  it("uses saved feedbackLanguage in generateFeedback requests", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");
    setFeedbackLanguage("vi");

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  grammar_points: [],
                  vocabulary: [],
                  fluency_notes: ["Câu tự nhiên."],
                  summary: {
                    topics_covered: ["Thời tiết"],
                    performance_rating: "excellent",
                    next_session_hint: "Luyện thêm kính ngữ.",
                  },
                }),
              },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    await generateFeedback(
      [{ id: "u1", role: "user", content: "今日は暑いですね。", timestamp: "" }],
      { title: "Weather", description: "Talk about weather" },
      "en"
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(body.messages[1].content).toContain("natural Vietnamese");
  });
});
