import { afterEach, describe, expect, it, vi } from "vitest";
import { extractJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import {
  generateFeedback,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  setTaskModelOverride,
  validateFeedbackJsonPayload,
} from "@/services/claude";
import {
  SENSEI_QUIZ_RESPONSE_SCHEMA,
  generateSenseiQuiz,
  validateGeneratedSenseiQuiz,
} from "@/services/sensei";
import { installMockBrowserStorage } from "./helpers/browser-env";

vi.mock("@/services/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/storage")>();
  return {
    ...actual,
    saveQuiz: vi.fn(async () => undefined),
  };
});

function makeValidQuizPayload(overrides?: Partial<{ badAnswerOnFirst: boolean }>) {
  const questions = Array.from({ length: 5 }, (_, i) => ({
    id: `q${i + 1}`,
    type: "multiple_choice",
    prompt: `問題${i + 1}：駅（___）行きます。`,
    promptReading: `もんだい${i + 1}：えき（___）いきます。`,
    options: ["に", "を", "で", "が"],
    optionReadings: ["に", "を", "で", "が"],
    correctAnswer: overrides?.badAnswerOnFirst && i === 0 ? "NOT_IN_OPTIONS" : "に",
    correctAnswerReading: "に",
    explanation: "方向を表す助詞は「に」です。",
    explanationReading: "ほうこうをあらわすじょしは「に」です。",
  }));

  return {
    reply: "助詞のクイズを用意しました。",
    quiz: {
      title: "助詞クイズ",
      titleReading: "じょしくいず",
      instructions: "正しい助詞を選んでください。",
      instructionsReading: "ただしいじょしをえらんでください。",
      questions,
    },
  };
}

describe("structured JSON validation, schema enforcement, and 1-retry repair", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("extracts and parses fenced or trailing-comma JSON objects safely", () => {
    const raw = 'Here is JSON:\n```json\n{"a": 1, "b": [1, 2,],}\n```';
    const extracted = extractJsonObject(raw);
    expect(parseLooseJsonObject(extracted)).toEqual({ a: 1, b: [1, 2] });
    expect(parseLooseJsonObject("[1, 2, 3]")).toBeNull();
    expect(parseLooseJsonObject("")).toBeNull();
  });

  it("rejects multiple_choice quiz questions when correctAnswer is missing from options", () => {
    const invalidPayload = makeValidQuizPayload({ badAnswerOnFirst: true });
    const res = validateGeneratedSenseiQuiz(JSON.stringify(invalidPayload));
    expect(res.parsed).toBeNull();
    expect(res.errors.some((e) => e.includes("Question #1"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Only 4 valid question"))).toBe(true);

    const validPayload = makeValidQuizPayload();
    const ok = validateGeneratedSenseiQuiz(JSON.stringify(validPayload));
    expect(ok.parsed).not.toBeNull();
    expect(ok.parsed?.questions).toHaveLength(5);
    expect(ok.errors).toEqual([]);
  });

  it("sends response_format + temperature=0 for generateSenseiQuiz and retries once on semantic error", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");
    setTaskModelOverride("quiz", { provider: "local", model: "gemma4:e2b" });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify(makeValidQuizPayload({ badAnswerOnFirst: true })),
                },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify(makeValidQuizPayload()),
                },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response);

    const quiz = await generateSenseiQuiz(
      "Give me an N5 particle quiz",
      { locale: "en", view: { kind: "screen", screen: "home" } },
      {
        id: "t1",
        messages: [],
        summary: "",
        createdAt: "2026-01-01T00:00:00Z",
        lastActiveAt: "2026-01-01T00:00:00Z",
        totalMessages: 0,
      },
      "{}"
    );

    expect(quiz.questions).toHaveLength(5);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(firstBody.temperature).toBe(0);
    expect(firstBody.max_tokens).toBe(2800);
    expect(firstBody.response_format?.json_schema?.name).toBe(SENSEI_QUIZ_RESPONSE_SCHEMA.name);

    const repairBody = JSON.parse(String(fetchSpy.mock.calls[1][1]?.body));
    expect(repairBody.messages[1].content).toContain("VALIDATION ERRORS:");
  });

  it("validates feedback JSON and retries once when first response is invalid", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    expect(validateFeedbackJsonPayload('{"grammar_points": []}').valid).toBe(false);

    const validFeedback = JSON.stringify({
      grammar_points: [],
      vocabulary: [],
      fluency_notes: ["Good pacing."],
      summary: {
        topics_covered: ["cafe"],
        performance_rating: "good",
        next_session_hint: "Practice polite requests.",
      },
    });

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: "not json at all" },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: validFeedback },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response);

    const raw = await generateFeedback(
      [{ id: "m1", role: "user", content: "コーヒーください", timestamp: "2026-01-01T00:00:00Z" }],
      { title: "Cafe", description: "Order coffee" }
    );

    expect(raw).toBe(validFeedback);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0][1]?.body));
    expect(firstBody.temperature).toBe(0);
    expect(firstBody.response_format?.json_schema?.name).toBe("tama_session_feedback");
  });
});
