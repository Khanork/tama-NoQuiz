import { describe, expect, it } from "vitest";
import {
  computePromptStemSimilarity,
  hasDanglingBlankAfterFinishedSentence,
} from "@/lib/quiz-quality";
import {
  detectRequestedJlptLevel,
  evaluateQuizJlptLevelCoverage,
} from "@/lib/jlpt-grammar";
import {
  hydrateQuizReadingsOffline,
  quizNeedsReadingHydration,
  readingDropsNonJapaneseTokens,
} from "@/services/quiz-readings";
import { isPlaceholderQuizText, validateGeneratedSenseiQuiz } from "@/services/sensei";
import type { Quiz } from "@/types";
import {
  ALL_LABELED_QUESTIONS_20,
  LABELED_QUIZZES_20,
  toRawQuizJson,
} from "./fixtures/labeled-quizzes-20";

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

describe("quiz quality — Task 2 deterministic validation on the 20 labeled questions", () => {
  it("catches Q1.5 dangling blank after finished sentence while accepting valid 2-sentence prompts", () => {
    const q15 = ALL_LABELED_QUESTIONS_20.find((q) => q.caseId === "Q1.5")!;
    expect(hasDanglingBlankAfterFinishedSentence(q15.prompt)).toBe(true);
    expect(
      hasDanglingBlankAfterFinishedSentence("きのう、デパートへいきました。とても（\u3000）。")
    ).toBe(false);

    const quiz1Res = validateGeneratedSenseiQuiz(toRawQuizJson(LABELED_QUIZZES_20[0]));
    expect(quiz1Res.parsed).toBeNull();
    expect(
      quiz1Res.errors.some((e) => e.includes("Question #5") && e.includes("dangling blank"))
    ).toBe(true);
  });

  it("catches exact duplicate Q2.4=Q2.2 and near-duplicate Q2.5≈Q2.3 inside Quiz 2", () => {
    const quiz2 = LABELED_QUIZZES_20[1];
    const q23 = quiz2.questions[2];
    const q25 = quiz2.questions[4];
    expect(computePromptStemSimilarity(q23.prompt, q25.prompt)).toBeGreaterThanOrEqual(0.72);

    // Give Quiz 2 a non-placeholder title to isolate duplicate errors
    const res = validateGeneratedSenseiQuiz(
      toRawQuizJson({ ...quiz2, title: "N5 過去形の練習" })
    );
    expect(res.parsed).toBeNull();
    expect(res.errors.some((e) => e.includes("Question #4 duplicates Question #2"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Question #5 is too similar to Question #3"))).toBe(
      true
    );
  });

  it("catches cross-quiz repetition Q3.1=Q2.1 when recent quiz prompts are provided", () => {
    const quiz2Prompts = LABELED_QUIZZES_20[1].questions.map((q) => q.prompt);
    const quiz3 = { ...LABELED_QUIZZES_20[2], title: "N5 動詞の練習" };

    const res = validateGeneratedSenseiQuiz(toRawQuizJson(quiz3), {
      recentPrompts: quiz2Prompts,
    });
    expect(res.parsed).toBeNull();
    expect(
      res.errors.some((e) => e.includes("Question #1 repeats a question from a recent quiz"))
    ).toBe(true);
  });

  it("enforces 3-4 distinct options and rejects duplicate or out-of-range options", () => {
    const baseQuiz = {
      reply: "N5のクイズです。",
      quiz: {
        title: "N5 助詞と動詞の練習",
        instructions: "最も自然な選択肢を選んでください。",
        questions: [
          {
            id: "q1",
            type: "multiple_choice",
            prompt: "きのう、デパートへ（\u3000）。",
            options: ["いきます", "いきました"], // too few (< 3)
            correctAnswer: "いきました",
            explanation: "きのうは過去形です。",
          },
          {
            id: "q2",
            type: "multiple_choice",
            prompt: "わたしは毎日、日本語を（\u3000）。",
            options: ["べんきょうします", "べんきょうしました", "べんきょうしますね", "べんきょうしません", "べんきょうしたい"], // too many (> 4)
            correctAnswer: "べんきょうします",
            explanation: "毎日の習慣です。",
          },
          {
            id: "q3",
            type: "multiple_choice",
            prompt: "きのう、コーヒーを（\u3000）。",
            options: ["飲みます", "飲みました", "飲みました "], // normalized duplicate
            correctAnswer: "飲みました",
            explanation: "過去形です。",
          },
          {
            id: "q4",
            type: "multiple_choice",
            prompt: "あした、友だちと海へ（\u3000）。",
            options: ["行きます", "行きました", "行かなかった"],
            correctAnswer: "行きます",
            explanation: "未来の予定です。",
          },
          {
            id: "q5",
            type: "multiple_choice",
            prompt: "図書館で本を（\u3000）はいけません。",
            options: ["食べて", "読んで", "借りて"],
            correctAnswer: "食べて",
            explanation: "禁止の表現です。",
          },
        ],
      },
    };

    const res = validateGeneratedSenseiQuiz(JSON.stringify(baseQuiz));
    expect(res.parsed).toBeNull();
    expect(res.errors.some((e) => e.includes("Question #1") && e.includes("at least 3"))).toBe(
      true
    );
    expect(res.errors.some((e) => e.includes("Question #2") && e.includes("at most 4"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Question #3") && e.includes("duplicate options"))).toBe(
      true
    );
  });

  it("produces zero false positives on a clean 5-question quiz assembled from user-labeled OK items", () => {
    const okIds = ["Q1.1", "Q1.4", "Q2.1", "Q2.2", "Q3.5"];
    const okQuestions = okIds.map((id, idx) => {
      const q = ALL_LABELED_QUESTIONS_20.find((item) => item.caseId === id)!;
      return {
        id: `q${idx + 1}`,
        type: "multiple_choice",
        prompt: q.prompt,
        promptReading: q.promptReading ?? "",
        options: q.options,
        optionReadings: q.optionReadings,
        correctAnswer: q.correctAnswer,
        explanation: q.explanation,
      };
    });

    const res = validateGeneratedSenseiQuiz(
      JSON.stringify({
        reply: "N5の過去形と習慣のクイズです。",
        quiz: {
          title: "N5 過去形と習慣の練習",
          instructions: "次の問題に答えてください。",
          questions: okQuestions,
        },
      })
    );

    expect(res.errors).toEqual([]);
    expect(res.parsed?.questions).toHaveLength(5);
  });
});

describe("quiz quality — Task 4 JLPT level grammar coverage check", () => {
  it("flags Quiz 4 (titled N4) because all 5 questions only test N5 grammar", () => {
    const quiz4 = LABELED_QUIZZES_20[3];
    expect(detectRequestedJlptLevel("Give me an N4 grammar quiz")).toBe("N4");
    expect(detectRequestedJlptLevel("Ｎ４の文法クイズ", quiz4.title)).toBe("N4");

    const coverage = evaluateQuizJlptLevelCoverage(quiz4.questions, "N4");
    expect(coverage.matchedQuestionCount).toBe(0);
    expect(coverage.meetsMinimumCoverage).toBe(false);

    const validated = validateGeneratedSenseiQuiz(toRawQuizJson(quiz4), {
      targetLevel: "N4",
    });
    expect(validated.parsed).toBeNull();
    expect(
      validated.errors.some((e) => e.includes("Quiz targets N4") && e.includes("0/5"))
    ).toBe(true);
  });

  it("accepts a genuine N4 grammar quiz exercising ～ようにする, ～そうだ, ～てみる, ～てしまう, 受身", () => {
    const realN4Quiz = {
      reply: "N4文法のクイズを用意しました。",
      quiz: {
        title: "N4レベルの文法と表現",
        instructions: "最も自然な表現を選んでください。",
        questions: [
          {
            id: "q1",
            type: "multiple_choice",
            prompt: "健康のために、毎日歩く（\u3000）しています。",
            options: ["ように", "ために", "そうに"],
            correctAnswer: "ように",
            explanation: "習慣をつける努力には「〜ようにする」を使います。",
          },
          {
            id: "q2",
            type: "multiple_choice",
            prompt: "空が暗くなってきました。今にも雨が降り（\u3000）です。",
            options: ["そう", "らしい", "はず"],
            correctAnswer: "そう",
            explanation: "見た目からの推量には「ます形＋そうだ」を使います。",
          },
          {
            id: "q3",
            type: "multiple_choice",
            prompt: "新しいカフェができたので、今度行って（\u3000）たいです。",
            options: ["み", "おき", "しまい"],
            correctAnswer: "み",
            explanation: "試しに何かするときは「〜てみる」を使います。",
          },
          {
            id: "q4",
            type: "multiple_choice",
            prompt: "寝坊して、大事な電車に乗り遅れて（\u3000）。",
            options: ["しまいました", "おきました", "みました"],
            correctAnswer: "しまいました",
            explanation: "残念な結果を表すときは「〜てしまう」を使います。",
          },
          {
            id: "q5",
            type: "multiple_choice",
            prompt: "満員電車で知らない人に足を踏ま（\u3000）。",
            options: ["れました", "せました", "いました"],
            correctAnswer: "れました",
            explanation: "迷惑を受けたときは受身形「踏まれました」を使います。",
          },
        ],
      },
    };

    const coverage = evaluateQuizJlptLevelCoverage(realN4Quiz.quiz.questions, "N4");
    expect(coverage.matchedQuestionCount).toBe(5);
    expect(coverage.meetsMinimumCoverage).toBe(true);

    const validated = validateGeneratedSenseiQuiz(JSON.stringify(realN4Quiz), {
      targetLevel: "N4",
    });
    expect(validated.errors).toEqual([]);
    expect(validated.parsed?.questions).toHaveLength(5);
  });
});

describe("quiz quality — Task 5 offline Lindera quiz readings preserving N5/N4", () => {
  it("detects corrupted LLM readings that turn N5/N4 into えいご / にーよん", () => {
    const q1 = LABELED_QUIZZES_20[0];
    const q4 = LABELED_QUIZZES_20[3];

    expect(readingDropsNonJapaneseTokens(q1.title, q1.titleReading)).toBe(true);
    expect(readingDropsNonJapaneseTokens(q4.title, q4.titleReading)).toBe(true);
    expect(readingDropsNonJapaneseTokens("N5レベルの文法と過去形", "N5れべるのぶんぽうとかこけい")).toBe(
      false
    );

    const brokenSavedQuiz: Quiz = {
      id: "quiz-n4-old",
      title: q4.title,
      titleReading: q4.titleReading,
      instructions: q4.instructions,
      instructionsReading: q4.instructionsReading,
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:00:00Z",
      source: "sensei",
      questions: [],
    };
    expect(quizNeedsReadingHydration(brokenSavedQuiz)).toBe(true);
  });

  it("hydrates quiz readings offline via converter without calling any LLM", async () => {
    const q1 = LABELED_QUIZZES_20[0];
    const mockLindera = async (text: string) =>
      text
        .replace("レベルの文法と過去形", "れべるのぶんぽうとかこけい")
        .replace("次の問題に答えてください。", "つぎのもんだいにこたえてください。")
        .replace("本", "ほん");

    const quiz: Quiz = {
      id: "quiz-n5-1",
      title: q1.title,
      titleReading: q1.titleReading, // corrupted "えいご..."
      instructions: q1.instructions,
      createdAt: "2026-12-14T00:00:00Z",
      updatedAt: "2026-12-14T00:00:00Z",
      source: "sensei",
      questions: [
        {
          id: "q1",
          type: "multiple_choice",
          prompt: "わたしは本を（\u3000）。",
          options: ["読みます", "読みました", "N5"],
          correctAnswer: "読みます",
          explanation: "説明です。",
        },
      ],
    };

    const hydrated = await hydrateQuizReadingsOffline(quiz, mockLindera);
    expect(hydrated.titleReading).toBe("N5れべるのぶんぽうとかこけい");
    expect(hydrated.instructionsReading).toBe("つぎのもんだいにこたえてください。");
    expect(hydrated.questions[0].promptReading).toBe("わたしはほんを（\u3000）。");
    // Pure non-Japanese option "N5" gets empty reading string, never fabricated hiragana
    expect(hydrated.questions[0].optionReadings?.[2]).toBe("");
    expect(quizNeedsReadingHydration(hydrated)).toBe(false);
  });
});
