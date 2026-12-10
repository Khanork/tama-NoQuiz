import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeJapaneseReply,
  analyzeVietnameseExplanation,
  checkGrammarGoldMatch,
  parseJsonOutput,
  parseNvidiaSmiCsv,
  parseOllamaPs,
  parseOllamaShow,
  validateAgainstSchema,
  validateQuizSemantics,
} from "../eval/metrics.mjs";
import { FEEDBACK_SCHEMA, QUIZ_SCHEMA } from "../eval/schemas.mjs";
import { aggregateBlindScores, buildBlindEvaluation } from "../eval/blind.mjs";

describe("eval suite integrity and metrics", () => {
  it("contains 36 fixed cases covering conversation, grammar, structured JSON, and Vietnamese", () => {
    const casesPath = path.resolve(process.cwd(), "eval/cases.json");
    const suite = JSON.parse(fs.readFileSync(casesPath, "utf8"));
    const byCategory = suite.cases.reduce((acc: Record<string, number>, c: { category: string }) => {
      acc[c.category] = (acc[c.category] ?? 0) + 1;
      return acc;
    }, {});

    expect(suite.cases).toHaveLength(36);
    expect(byCategory.conversation).toBe(15);
    expect(byCategory.grammar_correction).toBe(8);
    expect(byCategory.structured_json).toBe(8);
    expect(byCategory.vietnamese_explanation).toBe(5);
  });

  it("detects clean Japanese vs romaji, parenthetical furigana, and think leaks", () => {
    expect(analyzeJapaneseReply("かしこまりました。アイスコーヒーおひとつですね。")).toMatchObject({
      hasJapanese: true,
      hasRomajiOrEnglish: false,
      hasParentheticalReading: false,
      hasThinkLeak: false,
      isCleanJapanese: true,
    });

    expect(analyzeJapaneseReply("Sure! コーヒーですね (coffee)")).toMatchObject({
      hasRomajiOrEnglish: true,
      isCleanJapanese: false,
    });

    expect(analyzeJapaneseReply("毎日散歩（さんぽ）します。")).toMatchObject({
      hasParentheticalReading: true,
      isCleanJapanese: false,
    });

    expect(analyzeJapaneseReply("<think>hmm</think>はい、わかりました。")).toMatchObject({
      hasThinkLeak: true,
      isCleanJapanese: false,
    });
  });

  it("validates Tama feedback and quiz JSON schemas strictly", () => {
    const validFeedback = {
      grammar_points: [
        { issue: "友達を会いました", correction: "友達に会いました", explanation: "Use に with 会う" },
      ],
      vocabulary: [
        {
          word: "会う",
          reading: "あう",
          meaning: "to meet",
          example: "友達に会いました。",
          source_session: "2026-01-01",
        },
      ],
      fluency_notes: ["Good polite tense"],
      summary: {
        topics_covered: ["yesterday"],
        performance_rating: "good",
        next_session_hint: "Review particles",
      },
    };
    expect(validateAgainstSchema(validFeedback, FEEDBACK_SCHEMA.schema).valid).toBe(true);
    expect(checkGrammarGoldMatch(validFeedback, ["友達に会いました"]).matched).toBe(true);

    const invalidFeedback = { ...validFeedback, extraField: true };
    expect(validateAgainstSchema(invalidFeedback, FEEDBACK_SCHEMA.schema).valid).toBe(false);

    const parsedFenced = parseJsonOutput("```json\n{\"a\":1}\n```");
    expect(parsedFenced.strictRawJson).toBe(false);
    expect(parsedFenced.usedFenceStrip).toBe(true);
    expect(parsedFenced.parsed).toEqual({ a: 1 });

    const validQuiz = {
      reply: "助詞のクイズを作りましょう。",
      quiz: {
        title: "N5助詞クイズ",
        instructions: "正しい助詞を選んでください。",
        questions: [
          { id: "q1", type: "multiple_choice", prompt: "友達＿会いました。", options: ["に", "を"], correctAnswer: "に", explanation: "会うは「に」を使います。" },
          { id: "q2", type: "multiple_choice", prompt: "水＿飲みます。", options: ["を", "で"], correctAnswer: "を", explanation: "目的語は「を」です。" },
          { id: "q3", type: "multiple_choice", prompt: "電車＿乗ります。", options: ["に", "を"], correctAnswer: "に", explanation: "乗るは「に」です。" },
        ],
      },
    };
    expect(validateAgainstSchema(validQuiz, QUIZ_SCHEMA.schema).valid).toBe(true);
    expect(validateQuizSemantics(validQuiz).valid).toBe(true);

    const badQuiz = structuredClone(validQuiz);
    badQuiz.quiz.questions[0].correctAnswer = "で";
    expect(validateQuizSemantics(badQuiz).valid).toBe(false);
  });

  it("checks Vietnamese explanations and parses Ollama/nvidia-smi telemetry", () => {
    expect(
      analyzeVietnameseExplanation(
        "Trợ từ は dùng để đánh dấu chủ đề câu, còn が nhấn mạnh chủ ngữ mới. Ví dụ: 私は学生です。"
      ).passesBasicCheck
    ).toBe(true);

    const show = parseOllamaShow(
      "  Model\n    architecture        qwen3\n    parameters          4.0B\n    context length      32768\n    quantization        Q4_K_M\n"
    );
    expect(show).toEqual({
      architecture: "qwen3",
      parameters: "4.0B",
      contextLength: "32768",
      quantization: "Q4_K_M",
    });

    const psGpu = parseOllamaPs(
      "NAME            ID              SIZE      PROCESSOR    CONTEXT    UNTIL\nqwen3.5:4b      abc123          3.4 GB    100% GPU     4096       4 minutes from now",
      "qwen3.5:4b"
    );
    expect(psGpu).toMatchObject({ processor: "100% GPU", is100PercentGpu: true, context: "4096" });

    const psSplit = parseOllamaPs(
      "NAME            ID              SIZE      PROCESSOR          CONTEXT    UNTIL\ngemma4:e4b      def456          6.7 GB    48%/52% CPU/GPU    4096       4 minutes from now",
      "gemma4:e4b"
    );
    expect(psSplit).toMatchObject({ processor: "48%/52% CPU/GPU", is100PercentGpu: false });

    const smi = parseNvidiaSmiCsv("NVIDIA GeForce RTX 2050, 4096 MiB, 3412 MiB, 420 MiB");
    expect(smi).toEqual({
      gpuName: "NVIDIA GeForce RTX 2050",
      memoryTotalMiB: 4096,
      memoryUsedMiB: 3412,
      memoryFreeMiB: 420,
    });
  });

  it("generates an anonymized blind sheet and aggregates scores back by real model", () => {
    const cases = [
      {
        id: "conv-n5-01",
        category: "conversation",
        jlpt: "N5",
        includeInBlind: true,
        scenarioTitle: "Cafe",
        setting: "Tokyo",
        characterRole: "Staff",
        messages: [{ role: "user", content: "コーヒーをください。" }],
      },
    ];
    const modelRuns = [
      {
        runId: "ollama:model-alpha:v1",
        model: "model-alpha",
        api: "v1",
        resultsByCaseId: { "conv-n5-01": [{ text: "かしこまりました。" }] },
      },
      {
        runId: "ollama:model-beta:v1",
        model: "model-beta",
        api: "v1",
        resultsByCaseId: { "conv-n5-01": [{ text: "Sure, one coffee!" }] },
      },
    ];

    const { markdown, key } = buildBlindEvaluation({ cases, modelRuns, seed: "test-seed" });
    expect(markdown).not.toContain("model-alpha");
    expect(markdown).not.toContain("model-beta");

    const slotA = key.cases["conv-n5-01"].A.runId;
    const filled = markdown
      .replace("Score [conv-n5-01:A]: hoi_thoai= /5 | jlpt= /5", "Score [conv-n5-01:A]: hoi_thoai=5 /5 | jlpt=5 /5")
      .replace("Score [conv-n5-01:B]: hoi_thoai= /5 | jlpt= /5", "Score [conv-n5-01:B]: hoi_thoai=2 /5 | jlpt=1 /5");

    const aggregated = aggregateBlindScores(filled, key);
    const alphaRow = aggregated.find((r) => r.runId === slotA);
    expect(alphaRow?.avgHoiThoai).toBe(5);
    expect(alphaRow?.avgJlpt).toBe(5);
  });
});
