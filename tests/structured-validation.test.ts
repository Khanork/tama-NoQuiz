import { afterEach, describe, expect, it, vi } from "vitest";
import { extractJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import {
  generateFeedback,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  setOpenRouterApiKey,
  setTaskModelOverride,
  validateFeedbackJsonPayload,
} from "@/services/claude";
import {
  SENSEI_QUIZ_RESPONSE_SCHEMA,
  generateSenseiQuiz,
  validateGeneratedSenseiQuiz,
} from "@/services/sensei";
import { saveQuiz } from "@/services/storage";
import { installMockBrowserStorage } from "./helpers/browser-env";

vi.mock("@/services/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/storage")>();
  return {
    ...actual,
    saveQuiz: vi.fn(async () => undefined),
  };
});

function makeValidQuizPayload(overrides?: Partial<{ badAnswerOnFirst: boolean }>) {
  const templates = [
    {
      prompt: "あした、駅（___）行きます。",
      promptReading: "あした、えき（___）いきます。",
      correctAnswer: "に",
      explanation: "方向を表す助詞は「に」です。",
      explanationReading: "ほうこうをあらわすじょしは「に」です。",
    },
    {
      prompt: "朝、コーヒー（___）飲みます。",
      promptReading: "あさ、こーひー（___）のみます。",
      correctAnswer: "を",
      explanation: "目的語を表す助詞は「を」です。",
      explanationReading: "もくてきごをあらわすじょしは「を」です。",
    },
    {
      prompt: "図書館（___）日本語を勉強します。",
      promptReading: "としょかん（___）にほんごをべんきょうします。",
      correctAnswer: "で",
      explanation: "動作の場所を表す助詞は「で」です。",
      explanationReading: "どうさのばしょをあらわすじょしは「で」です。",
    },
    {
      prompt: "週末、公園（___）桜が咲いています。",
      promptReading: "しゅうまつ、こうえん（___）さくらがさいています。",
      correctAnswer: "に",
      explanation: "存在の場所を表す助詞は「に」です。",
      explanationReading: "そんざいのばしょをあらわすじょしは「に」です。",
    },
    {
      prompt: "新しいレストラン（___）とても人気です。",
      promptReading: "あたらしいれすとらん（___）とてもにんきです。",
      correctAnswer: "が",
      explanation: "主語を示す助詞は「が」です。",
      explanationReading: "しゅごをしめすじょしは「が」です。",
    },
  ];

  const questions = templates.map((tpl, i) => ({
    id: `q${i + 1}`,
    type: "multiple_choice",
    prompt: tpl.prompt,
    promptReading: tpl.promptReading,
    options: ["に", "を", "で", "が"],
    optionReadings: ["に", "を", "で", "が"],
    correctAnswer: overrides?.badAnswerOnFirst && i === 0 ? "NOT_IN_OPTIONS" : tpl.correctAnswer,
    correctAnswerReading: tpl.correctAnswer,
    explanation: tpl.explanation,
    explanationReading: tpl.explanationReading,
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
    vi.clearAllMocks();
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

  it("rejects all 5 real broken N5 quiz questions (no blank + verbatim answer leak)", () => {
    const realBrokenQuiz = {
      reply: "N5のクイズを用意しました。",
      quiz: {
        title: "N5レベルの練習",
        titleReading: "えぬごーすれべるのれんしゅう",
        instructions: "文法と語彙について、最も自然な選択肢を選んでください。",
        instructionsReading: "ぶんぽうとごいについて、もっともしぜんなせんたくしをえらんでください。",
        questions: [
          {
            id: "q1",
            type: "multiple_choice",
            prompt: "きのう、えいがをみました。",
            options: ["見ます", "見た", "みている"],
            optionReadings: ["みます", "みた", "みている"],
            correctAnswer: "見た",
            correctAnswerReading: "みた",
            explanation: "きのうのことなので過去形を使います。",
          },
          {
            id: "q2",
            type: "multiple_choice",
            prompt: "わたしのしゅみは、ほんをよむことです。",
            options: ["本を読む", "本を読んで", "読む本"],
            optionReadings: ["ほんをよむ", "ほんをよんで", "よむほん"],
            correctAnswer: "本を読む",
            correctAnswerReading: "ほんをよむ",
            explanation: "「〜こと」の前は辞書形を使います。",
          },
          {
            id: "q3",
            type: "multiple_choice",
            prompt: "コーヒーをのみたいです、けど、おみずがありません。",
            promptReading: "こーひーをのみたいです、けど、おみずがありません。",
            options: ["でも", "けど", "だから"],
            correctAnswer: "けど",
            explanation: "逆接には「けど」を使います。",
          },
          {
            id: "q4",
            type: "multiple_choice",
            prompt: "きのう、デパートへいきました。とてもたのしかったです。",
            promptReading: "きのう、でぱーとへいきました。とてもたのしかったです。",
            options: ["行きます", "行った", "行っている"],
            optionReadings: ["いきます", "いった", "いっている"],
            correctAnswer: "行った",
            correctAnswerReading: "いった",
            explanation: "過去の出来事なので過去形です。",
          },
          {
            id: "q5",
            type: "multiple_choice",
            prompt: "わたしはアニメをみるのがすきです。",
            promptReading: "わたしはあにめをみるのがすきです。",
            options: ["アニメを見る", "アニメを見て", "見るアニメ"],
            optionReadings: ["あにめをみる", "あにめをみて", "みるあにめ"],
            correctAnswer: "アニメを見る",
            correctAnswerReading: "あにめをみる",
            explanation: "「〜のがすき」の前は辞書形を使います。",
          },
        ],
      },
    };

    const res = validateGeneratedSenseiQuiz(JSON.stringify(realBrokenQuiz));
    expect(res.parsed).toBeNull();
    // Every single one of the 5 questions must be flagged!
    for (let i = 1; i <= 5; i += 1) {
      expect(res.errors.some((e) => e.includes(`Question #${i}`))).toBe(true);
    }
    // Q3 must specifically catch verbatim leak of "けど"
    expect(res.errors.some((e) => e.includes("Question #3") && e.includes("leaks correctAnswer"))).toBe(true);
    // Q2 and Q5 must catch reading leaks too
    expect(res.errors.some((e) => e.includes("Question #2") && e.includes("leaks correctAnswer reading"))).toBe(true);
    expect(res.errors.some((e) => e.includes("Question #5") && e.includes("leaks correctAnswer reading"))).toBe(true);
  });

  it("rejects answer leak even when prompt has a blank, and rejects missing required fields", () => {
    const payload = makeValidQuizPayload();
    // Question 1 has a blank but leaks the 2-char answer verbatim
    payload.quiz.questions[0] = {
      ...payload.quiz.questions[0],
      prompt: "コーヒーを飲みたいです、けど、お水が（　）。",
      options: ["でも", "けど", "だから"],
      optionReadings: ["でも", "けど", "だから"],
      correctAnswer: "けど",
      correctAnswerReading: "けど",
    };
    const leakRes = validateGeneratedSenseiQuiz(JSON.stringify(payload));
    expect(leakRes.parsed).toBeNull();
    expect(leakRes.errors.some((e) => e.includes("Question #1") && e.includes("leaks correctAnswer"))).toBe(true);

    const missingFields = makeValidQuizPayload();
    missingFields.quiz.title = "   ";
    missingFields.quiz.instructions = "";
    missingFields.quiz.questions[1].explanation = "";
    const missingRes = validateGeneratedSenseiQuiz(JSON.stringify(missingFields));
    expect(missingRes.parsed).toBeNull();
    expect(missingRes.errors).toContain("Missing quiz.title");
    expect(missingRes.errors).toContain("Missing quiz.instructions");
    expect(missingRes.errors.some((e) => e.includes("Question #2 is missing explanation"))).toBe(true);

    // Valid explicit direct question without blank is still accepted
    const directQuestion = makeValidQuizPayload();
    directQuestion.quiz.questions[0] = {
      id: "q1",
      type: "multiple_choice",
      prompt: "「食べる」の過去形（た形）はどれですか？",
      promptReading: "「たべる」のかこけい（たけい）はどれですか？",
      options: ["食べた", "食べて", "食べない"],
      optionReadings: ["たべた", "たべて", "たべない"],
      correctAnswer: "食べた",
      correctAnswerReading: "たべた",
      explanation: "一段動詞は「る」を取って「た」をつけます。",
      explanationReading: "いちだんどうしは「る」をとって「た」をつけます。",
    };
    expect(validateGeneratedSenseiQuiz(JSON.stringify(directQuestion)).parsed).not.toBeNull();
  });

  it("throws clear error and never saves a broken quiz when both attempts fail validation", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");

    const brokenPayload = {
      reply: "クイズです。",
      quiz: {
        title: "N5レベルの練習",
        instructions: "選んでください。",
        questions: [
          {
            id: "q1",
            type: "multiple_choice",
            prompt: "きのう、えいがをみました。",
            options: ["見ます", "見た", "みている"],
            correctAnswer: "見た",
            explanation: "過去形です。",
          },
        ],
      },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: JSON.stringify(brokenPayload) },
              finish_reason: "stop",
            },
          ],
        }),
    } as Response);

    await expect(
      generateSenseiQuiz(
        "N5 quiz",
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
      )
    ).rejects.toThrow(/Could not generate a valid quiz after retrying/i);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(saveQuiz).not.toHaveBeenCalled();
  });

  it("prioritizes configured cloud quiz model over local main/sensei provider", async () => {
    installMockBrowserStorage();
    setLLMProvider("local");
    setLocalBaseUrl("http://127.0.0.1:11434/v1");
    setLocalModel("gemma4:e2b");
    await setOpenRouterApiKey("sk-or-test-cloud-quiz-key");
    setTaskModelOverride("sensei", { provider: "local", model: "gemma4:e2b" });
    setTaskModelOverride("quiz", {
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4.5",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("openrouter.ai/api/v1/models")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ data: [] }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [
              {
                message: { role: "assistant", content: JSON.stringify(makeValidQuizPayload()) },
                finish_reason: "stop",
              },
            ],
          }),
      } as Response;
    });

    const quiz = await generateSenseiQuiz(
      "Make an N5 particle quiz",
      { locale: "en", view: { kind: "screen", screen: "home" } },
      {
        id: "t2",
        messages: [],
        summary: "",
        createdAt: "2026-01-01T00:00:00Z",
        lastActiveAt: "2026-01-01T00:00:00Z",
        totalMessages: 0,
      },
      "{}"
    );

    expect(quiz.questions).toHaveLength(5);
    const completionCall = fetchSpy.mock.calls.find(([url]) =>
      String(url).includes("/chat/completions")
    );
    expect(completionCall).toBeDefined();
    expect(String(completionCall?.[0])).toContain("openrouter.ai/api/v1/chat/completions");
    const reqBody = JSON.parse(String(completionCall?.[1]?.body));
    expect(reqBody.model).toBe("anthropic/claude-sonnet-4.5");
  });
});
