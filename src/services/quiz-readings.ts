import { sendStructuredMessage, type JsonSchemaRequest } from "@/services/claude";
import { japaneseToHiragana } from "@/services/japanese";
import { extractJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import { isTauriRuntime } from "@/services/secrets";
import { saveQuiz } from "@/services/storage";
import type { Quiz } from "@/types";

const QUIZ_READINGS_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "tama_quiz_readings",
  schema: {
    type: "object",
    properties: {
      titleReading: { type: "string" },
      instructionsReading: { type: "string" },
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            promptReading: { type: "string" },
            optionReadings: { type: "array", items: { type: "string" } },
            correctAnswerReading: { type: "string" },
            explanationReading: { type: "string" },
          },
          required: [
            "id",
            "promptReading",
            "optionReadings",
            "correctAnswerReading",
            "explanationReading",
          ],
          additionalProperties: false,
        },
      },
    },
    required: ["titleReading", "instructionsReading", "questions"],
    additionalProperties: false,
  },
};

const JAPANESE_CHAR_REGEX = /[\u3040-\u30ff\u3400-\u9fff]/u;
const LATIN_OR_DIGIT_TOKEN_REGEX = /[A-Za-z0-9]+/g;

interface QuizQuestionReadingPatch {
  id: string;
  promptReading?: string;
  optionReadings?: string[];
  correctAnswerReading?: string;
  explanationReading?: string;
}

function hasJapanese(text: string | undefined): boolean {
  return typeof text === "string" && JAPANESE_CHAR_REGEX.test(text);
}

/**
 * Detect corrupted LLM-generated readings that phonetically mangled or dropped
 * non-Japanese tokens (e.g. "N5レベルの文法と過去形" -> "えいごのぶんぽうとかこけい"
 * or "N4レベルの文法と表現" -> "にーよんれべるのぶんぽうとひょうげん").
 */
export function readingDropsNonJapaneseTokens(
  text: string | undefined,
  reading: string | undefined
): boolean {
  if (!text || !reading) {
    return false;
  }
  const tokens = text.normalize("NFKC").match(LATIN_OR_DIGIT_TOKEN_REGEX);
  if (!tokens || tokens.length === 0) {
    return false;
  }
  const normalizedReading = reading.normalize("NFKC").toLowerCase();
  return tokens.some((token) => !normalizedReading.includes(token.toLowerCase()));
}

function needsReading(text: string | undefined, reading: string | undefined): boolean {
  if (!hasJapanese(text)) {
    return false;
  }
  const trimmed = typeof reading === "string" ? reading.trim() : "";
  if (trimmed.length === 0) {
    return true;
  }
  return readingDropsNonJapaneseTokens(text, trimmed);
}

export function quizNeedsReadingHydration(quiz: Quiz): boolean {
  if (needsReading(quiz.title, quiz.titleReading) || needsReading(quiz.instructions, quiz.instructionsReading)) {
    return true;
  }

  return quiz.questions.some((question) => {
    if (needsReading(question.prompt, question.promptReading)) {
      return true;
    }

    if (needsReading(question.correctAnswer, question.correctAnswerReading)) {
      return true;
    }

    if (needsReading(question.explanation, question.explanationReading)) {
      return true;
    }

    return (question.options ?? []).some((option, index) =>
      needsReading(option, question.optionReadings?.[index])
    );
  });
}

function getOptionalString(record: Record<string, unknown>, key: string, fallbackKey?: string): string | undefined {
  const value = record[key];
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (fallbackKey) {
    const fallbackValue = record[fallbackKey];
    if (typeof fallbackValue === "string" && fallbackValue.trim()) {
      return fallbackValue.trim();
    }
  }

  return undefined;
}

function getOptionalStringArray(record: Record<string, unknown>, key: string, fallbackKey?: string): string[] | undefined {
  const value = record[key];
  const fallbackValue = fallbackKey ? record[fallbackKey] : undefined;
  const source = Array.isArray(value) ? value : Array.isArray(fallbackValue) ? fallbackValue : undefined;

  if (!source) {
    return undefined;
  }

  const normalized = source.map((item) => typeof item === "string" ? item.trim() : "");

  return normalized.length > 0 ? normalized : undefined;
}

function parseQuizReadingsResponse(raw: string): {
  titleReading?: string;
  instructionsReading?: string;
  questions: QuizQuestionReadingPatch[];
} | null {
  const parsed = parseLooseJsonObject(extractJsonObject(raw));
  if (!parsed) {
    return null;
  }

  const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : null;
  if (!rawQuestions) {
    return null;
  }

  const questions: QuizQuestionReadingPatch[] = [];
  for (const value of rawQuestions) {
    if (!value || typeof value !== "object") {
      continue;
    }

    const record = value as Record<string, unknown>;
    const id = getOptionalString(record, "id");
    if (!id) {
      continue;
    }

    questions.push({
      id,
      promptReading: getOptionalString(record, "promptReading", "prompt_reading"),
      optionReadings: getOptionalStringArray(record, "optionReadings", "option_readings"),
      correctAnswerReading: getOptionalString(record, "correctAnswerReading", "correct_answer_reading"),
      explanationReading: getOptionalString(record, "explanationReading", "explanation_reading"),
    });
  }

  return {
    titleReading: getOptionalString(parsed, "titleReading", "title_reading"),
    instructionsReading: getOptionalString(parsed, "instructionsReading", "instructions_reading"),
    questions,
  };
}

function buildQuizReadingPrompt(): string {
  return `You add hiragana readings to an existing Japanese learning quiz for a desktop app.

Return ONLY valid JSON with no markdown fences and no extra commentary.

Output schema:
{
  "titleReading": "hiragana reading for any Japanese in the quiz title",
  "instructionsReading": "hiragana reading for any Japanese in the instructions",
  "questions": [
    {
      "id": "q1",
      "promptReading": "hiragana reading for any Japanese in the prompt",
      "optionReadings": ["hiragana reading for option 1", "hiragana reading for option 2"],
      "correctAnswerReading": "hiragana reading for any Japanese in the correct answer",
      "explanationReading": "hiragana reading for any Japanese in the explanation"
    }
  ]
}

Rules:
- Every reading value must use only hiragana.
- Match the meaning and order of the paired Japanese text exactly.
- For mixed English/Japanese strings, provide only the pronunciation of the Japanese wording.
- Omit a reading field when the paired text has no Japanese.
- Keep the questions array aligned by id with the provided quiz data.
- If an option has no Japanese, use an empty string in that position so the array length still matches.`;
}

async function convertReadingOffline(
  text: string | undefined,
  converter: (input: string) => Promise<string>
): Promise<string | undefined> {
  if (!text || !hasJapanese(text)) {
    return undefined;
  }
  const converted = (await converter(text)).trim();
  return converted || undefined;
}

/**
 * Compute deterministic hiragana readings for all quiz fields using the
 * local Rust Lindera IPADIC analyzer (0 LLM calls, preserves N5/N4/Latin/digits).
 */
export async function hydrateQuizReadingsOffline(
  quiz: Quiz,
  converter: (input: string) => Promise<string> = japaneseToHiragana
): Promise<Quiz> {
  const [titleReading, instructionsReading, questions] = await Promise.all([
    convertReadingOffline(quiz.title, converter),
    convertReadingOffline(quiz.instructions, converter),
    Promise.all(
      quiz.questions.map(async (question) => {
        const [promptReading, optionReadings, correctAnswerReading, explanationReading] =
          await Promise.all([
            convertReadingOffline(question.prompt, converter),
            question.options
              ? Promise.all(
                  question.options.map(async (option) =>
                    hasJapanese(option) ? (await converter(option)).trim() : ""
                  )
                )
              : Promise.resolve(undefined),
            convertReadingOffline(question.correctAnswer, converter),
            convertReadingOffline(question.explanation, converter),
          ]);

        return {
          ...question,
          promptReading,
          optionReadings,
          correctAnswerReading,
          explanationReading,
        };
      })
    ),
  ]);

  return {
    ...quiz,
    titleReading,
    instructionsReading,
    questions,
  };
}

export async function ensureQuizReadings(
  quiz: Quiz,
  options?: { offlineConverter?: (input: string) => Promise<string> }
): Promise<Quiz> {
  if (!quizNeedsReadingHydration(quiz)) {
    return quiz;
  }

  if (options?.offlineConverter || isTauriRuntime()) {
    try {
      const updated = await hydrateQuizReadingsOffline(
        quiz,
        options?.offlineConverter ?? japaneseToHiragana
      );
      if (JSON.stringify(updated) !== JSON.stringify(quiz)) {
        await saveQuiz(updated);
      }
      return updated;
    } catch (offlineError) {
      console.warn(
        "Offline Lindera quiz reading hydration failed; falling back to LLM:",
        offlineError
      );
    }
  }

  const payload = {
    title: quiz.title,
    instructions: quiz.instructions,
    questions: quiz.questions.map((question) => ({
      id: question.id,
      prompt: question.prompt,
      options: question.options ?? [],
      correctAnswer: question.correctAnswer,
      explanation: question.explanation,
    })),
  };

  const rawResponse = await sendStructuredMessage(
    [
      {
        id: "quiz-reading-hydration",
        role: "user",
        content: `Add hiragana readings to this quiz JSON:\n${JSON.stringify(payload)}`,
        timestamp: new Date().toISOString(),
      },
    ],
    buildQuizReadingPrompt(),
    {
      task: "quiz",
      responseSchema: QUIZ_READINGS_RESPONSE_SCHEMA,
      maxTokens: 2400,
      subject: "the quiz readings",
    }
  );

  let parsed = parseQuizReadingsResponse(rawResponse);
  if (!parsed) {
    const repairedResponse = await sendStructuredMessage(
      [
        {
          id: "quiz-reading-hydration-repair",
          role: "user",
          content:
            `Repair this quiz readings JSON to match the exact schema.\n\n` +
            `QUIZ INPUT:\n${JSON.stringify(payload)}\n\n` +
            `INVALID RESPONSE:\n${rawResponse}`,
          timestamp: new Date().toISOString(),
        },
      ],
      buildQuizReadingPrompt(),
      {
        task: "quiz",
        responseSchema: QUIZ_READINGS_RESPONSE_SCHEMA,
        maxTokens: 2400,
        subject: "the quiz readings",
      }
    );
    parsed = parseQuizReadingsResponse(repairedResponse);
    if (!parsed) {
      throw new Error("Failed to parse quiz readings.");
    }
  }

  const byQuestionId = new Map(parsed.questions.map((question) => [question.id, question]));
  const updated: Quiz = {
    ...quiz,
    titleReading: quiz.titleReading ?? parsed.titleReading,
    instructionsReading: quiz.instructionsReading ?? parsed.instructionsReading,
    questions: quiz.questions.map((question) => {
      const patch = byQuestionId.get(question.id);
      return {
        ...question,
        promptReading: question.promptReading ?? patch?.promptReading,
        optionReadings:
          question.optionReadings ??
          (patch?.optionReadings && patch.optionReadings.length === (question.options?.length ?? 0)
            ? patch.optionReadings
            : undefined),
        correctAnswerReading: question.correctAnswerReading ?? patch?.correctAnswerReading,
        explanationReading: question.explanationReading ?? patch?.explanationReading,
      };
    }),
  };

  if (JSON.stringify(updated) !== JSON.stringify(quiz)) {
    await saveQuiz(updated);
  }

  return updated;
}
