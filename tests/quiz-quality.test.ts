import { describe, expect, it } from "vitest";
import { isPlaceholderQuizText, validateGeneratedSenseiQuiz } from "@/services/sensei";
import { LABELED_QUIZZES_20, toRawQuizJson } from "./fixtures/labeled-quizzes-20";

describe("quiz quality — Task 1 placeholder root-cause protection", () => {
  it("detects generic Japanese and English placeholder strings including なにかをしました", () => {
    expect(isPlaceholderQuizText("なにかをしました")).toBe(true);
    expect(isPlaceholderQuizText("何かをしました。")).toBe(true);
    expect(isPlaceholderQuizText("choice A")).toBe(true);
    expect(isPlaceholderQuizText("Option 1")).toBe(true);
    expect(isPlaceholderQuizText("...")).toBe(true);

    expect(isPlaceholderQuizText("N5レベルの文法と過去形")).toBe(false);
    expect(isPlaceholderQuizText("いきました")).toBe(false);
    expect(isPlaceholderQuizText("きのう、デパートへ（\u3000）。")).toBe(false);
  });

  it("rejects Quiz 2 and Quiz 3 whose title is the generic placeholder なにかをしました", () => {
    const quiz2 = LABELED_QUIZZES_20[1];
    const quiz3 = LABELED_QUIZZES_20[2];

    const res2 = validateGeneratedSenseiQuiz(toRawQuizJson(quiz2));
    expect(res2.parsed).toBeNull();
    expect(res2.errors.some((e) => e.includes("quiz.title") && e.includes("なにかをしました"))).toBe(
      true
    );

    const res3 = validateGeneratedSenseiQuiz(toRawQuizJson(quiz3));
    expect(res3.parsed).toBeNull();
    expect(res3.errors.some((e) => e.includes("quiz.title") && e.includes("なにかをしました"))).toBe(
      true
    );
  });

  it("rejects なにかをしました if it ever appears inside question options", () => {
    const raw = JSON.stringify({
      reply: "N5クイズです。",
      quiz: {
        title: "N5 過去形の練習",
        instructions: "正しい答えを選んでください。",
        questions: Array.from({ length: 5 }, (_, i) => ({
          id: `q${i + 1}`,
          type: "multiple_choice",
          prompt: `きのう、レストラン${i + 1}で（\u3000）。`,
          options:
            i === 4
              ? ["食べました", "食べます", "なにかをしました"]
              : ["食べました", "食べます", "食べません"],
          correctAnswer: "食べました",
          explanation: "きのうのことなので過去形を使います。",
        })),
      },
    });

    const res = validateGeneratedSenseiQuiz(raw);
    expect(res.parsed).toBeNull();
    expect(
      res.errors.some((e) => e.includes("Question #5") && e.includes("placeholder option"))
    ).toBe(true);
  });
});
