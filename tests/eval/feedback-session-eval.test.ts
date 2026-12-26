import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TASK_TEMPERATURES,
  formatFeedbackTranscript,
  generateFeedback,
  sendStructuredMessage,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
  validateFeedbackJsonPayload,
  type JsonSchemaRequest,
} from "@/services/claude";
import { parseFeedbackResponse } from "@/services/feedback-parser";
import { formatLocalDate } from "@/services/local-date";
import type { GrammarPoint, Message, SessionFeedback } from "@/types";
import { installMockBrowserStorage } from "../helpers/browser-env";
import rawCases from "./feedback-cases.json";
import rawSessions from "./feedback-sessions.json";

interface FeedbackEvalCase {
  id: string;
  ja: string;
  ok: boolean;
  gold?: string;
  alt?: string[];
  cat?: string;
}

interface SessionSpec {
  id: string;
  caseIds: string[];
}

const EVAL_CASES = rawCases as FeedbackEvalCase[];
const CASE_BY_ID = new Map(EVAL_CASES.map((c) => [c.id, c]));
const TEACHER_TURNS = rawSessions.teacherTurns as string[];
const SESSIONS = rawSessions.sessions as SessionSpec[];

const RUN_EVAL = process.env.EVAL_FEEDBACK_SESSIONS === "1";
const OLLAMA_ORIGIN = "http://127.0.0.1:11434";
const TARGET_MODEL = "gemma4:e2b";
const RUNS_PER_SESSION = 3;

const PUNCT_AND_SPACE_RE = /[\s\u3000。、．，,.!！?？「」『』（）()・…〜~"'`]+/g;

function normalizeJa(text: string): string {
  return text.replace(PUNCT_AND_SPACE_RE, "").trim();
}

const FEEDBACK_SYSTEM_PROMPT =
  "You are a Japanese language teacher who reviews practice conversation transcripts and returns structured JSON feedback. You NEVER continue the conversation — you only analyze it. Return ONLY valid JSON, no markdown fences, no extra text.";

const FEEDBACK_SCHEMA_COPY: JsonSchemaRequest = {
  name: "tama_session_feedback",
  schema: {
    type: "object",
    properties: {
      grammar_points: {
        type: "array",
        items: {
          type: "object",
          properties: {
            issue: { type: "string" },
            correction: { type: "string" },
            explanation: { type: "string" },
            possible_asr_error: { type: "boolean" },
          },
          required: ["issue", "correction", "explanation"],
          additionalProperties: false,
        },
      },
      vocabulary: {
        type: "array",
        items: {
          type: "object",
          properties: {
            word: { type: "string" },
            reading: { type: "string" },
            meaning: { type: "string" },
            example: { type: "string" },
            source_session: { type: "string" },
          },
          required: ["word", "reading", "meaning", "example", "source_session"],
          additionalProperties: false,
        },
      },
      fluency_notes: { type: "array", items: { type: "string" } },
      summary: {
        type: "object",
        properties: {
          topics_covered: { type: "array", items: { type: "string" } },
          performance_rating: {
            type: "string",
            enum: ["needs_work", "good", "excellent"],
          },
          next_session_hint: { type: "string" },
        },
        required: ["topics_covered", "performance_rating", "next_session_hint"],
        additionalProperties: false,
      },
    },
    required: ["grammar_points", "vocabulary", "fluency_notes", "summary"],
    additionalProperties: false,
  },
};

/**
 * Variant V prompt: exact copy of `buildFeedbackUserPrompt` (claude.ts:2912-2976)
 * with NO example object inside "grammar_points" (empty array `[]` + prose description
 * of item fields). Same system prompt, schema, temperature, and maxTokens as G.
 */
function buildVariantVUserPrompt(
  messages: ReadonlyArray<Message>,
  context: { title: string; description: string }
): string {
  const targetLanguage = "English";
  const transcript = formatFeedbackTranscript(messages);
  const contextLine = `Scenario: "${context.title}" — ${context.description}`;

  return `Please analyze this practice conversation and provide feedback.

${contextLine}

TRANSCRIPT:
${transcript}

Return your analysis as JSON in exactly this format:
{
  "grammar_points": [],
  "vocabulary": [
    { "word": "Japanese word", "reading": "hiragana reading", "meaning": "${targetLanguage} meaning", "example": "short natural Japanese-only example sentence using the word", "source_session": "${formatLocalDate()}" }
  ],
  "fluency_notes": ["observations about natural phrasing, nuance, etc."],
  "summary": {
    "topics_covered": ["topic1", "topic2"],
    "performance_rating": "needs_work" or "good" or "excellent",
    "next_session_hint": "suggestion for next practice"
  }
}

For "grammar_points": leave it as an empty array [] if there are no genuine grammar errors. Only add an item when the student actually made a grammar mistake; each item must be an object with fields "issue" (what the student said wrong), "correction" (correct Japanese form), "explanation" (brief explanation in ${targetLanguage}), and "possible_asr_error" (boolean, false unless an uncertain ASR span caused it).

Focus on:
- Genuine grammar mistakes the student made. Do NOT invent mistakes or flag sentences that are already grammatically correct and natural; if there are no genuine errors, return an empty "grammar_points" array.
- Accurate Japanese grammatical terminology:
  - です and だ are the copula / auxiliary verb (助動詞 / copula), NOT particles (助詞). Never refer to です or だ as a particle.
  - When mentioning examples of particles (such as は, が, を, に, で, へ, と, から, まで, の, も, か, よ, ね), never imply that a short example list is exhaustive — do not use the word "only" (or "chỉ") to describe a partial list of particles.
- Handling [LOW_ASR_CONFIDENCE: ...] annotations:
  - If a student line has a [LOW_ASR_CONFIDENCE: ...] tag, speech recognition was uncertain on those words.
  - If an odd or nonsensical word/phrase matches a [LOW_ASR_CONFIDENCE: ...] span, either ignore it completely or mark that grammar_points item with "possible_asr_error": true instead of grading it as a learner grammar mistake.
- Key vocabulary from the conversation (especially words the student used or should learn)
- Natural phrasing alternatives
- Overall performance
- Write grammar explanations, vocabulary meanings, fluency notes, topics_covered, and next_session_hint in natural ${targetLanguage}.
- In "topics_covered", return each topic as its own separate short string element in the array (do not join multiple topics with commas in one string).
- For every vocabulary item, the "example" must be written in Japanese without any English, Vietnamese, Spanish, romaji, translations, glosses, quotes, or parentheses in that field.
- Return a single valid JSON object. Do not use markdown fences.
- Escape all double quotes inside JSON strings.
- Do not leave any string, array, or object unterminated.

Be encouraging but honest.`;
}

async function runVariantV(
  messages: Message[],
  context: { title: string; description: string }
): Promise<string> {
  const userMessage = buildVariantVUserPrompt(messages, context);
  const firstResponse = await sendStructuredMessage(
    [{ id: "feedback-request-v", role: "user", content: userMessage, timestamp: "" }],
    FEEDBACK_SYSTEM_PROMPT,
    {
      task: "feedback",
      maxTokens: 4096,
      temperature: TASK_TEMPERATURES.structured,
      responseSchema: FEEDBACK_SCHEMA_COPY,
      subject: "the session feedback",
    }
  );

  const firstValidation = validateFeedbackJsonPayload(firstResponse);
  if (firstValidation.valid) {
    return firstResponse;
  }

  const repairMessage =
    `Your previous JSON feedback failed validation (${firstValidation.errors.join("; ")}).\n` +
    `Repair it into a single valid JSON object matching the exact schema without changing the pedagogical analysis.\n\n` +
    `PREVIOUS RESPONSE:\n${firstResponse}`;

  return sendStructuredMessage(
    [{ id: "feedback-repair-v", role: "user", content: repairMessage, timestamp: "" }],
    FEEDBACK_SYSTEM_PROMPT,
    {
      task: "feedback",
      maxTokens: 4096,
      temperature: TASK_TEMPERATURES.structured,
      responseSchema: FEEDBACK_SCHEMA_COPY,
      subject: "the session feedback",
    }
  );
}

function buildSessionMessages(session: SessionSpec): Message[] {
  const messages: Message[] = [];
  let seq = 0;
  for (let i = 0; i < session.caseIds.length; i += 1) {
    const teacherText = TEACHER_TURNS[i % TEACHER_TURNS.length];
    messages.push({
      id: `${session.id}-t-${i + 1}`,
      role: "assistant",
      content: teacherText,
      timestamp: `2026-12-26T00:00:${String(seq++).padStart(2, "0")}.000Z`,
    });
    const item = CASE_BY_ID.get(session.caseIds[i]);
    if (!item) {
      throw new Error(`Unknown caseId ${session.caseIds[i]} in session ${session.id}`);
    }
    messages.push({
      id: `${session.id}-u-${i + 1}`,
      role: "user",
      content: item.ja,
      timestamp: `2026-12-26T00:00:${String(seq++).padStart(2, "0")}.000Z`,
    });
  }
  return messages;
}

function isUnchangedOrNonePoint(
  gp: GrammarPoint,
  normalizedStudentSentences: ReadonlySet<string>
): boolean {
  const issue = gp.issue.trim();
  if (!issue || /^none$/i.test(issue)) return true;
  const normCorr = normalizeJa(gp.correction);
  if (normCorr && normalizedStudentSentences.has(normCorr)) return true;
  return false;
}

function findMatchedWrongIds(
  points: readonly GrammarPoint[],
  wrongCases: readonly FeedbackEvalCase[]
): string[] {
  const normCorrections = points
    .filter((gp) => gp.possible_asr_error !== true)
    .map((gp) => normalizeJa(gp.correction))
    .filter(Boolean);

  const matched: string[] = [];
  for (const item of wrongCases) {
    const targets = [item.gold ?? "", ...(item.alt ?? [])].map(normalizeJa).filter(Boolean);
    if (targets.some((t) => normCorrections.includes(t))) {
      matched.push(item.id);
    }
  }
  return matched;
}

interface SessionRunRecord {
  variant: "G" | "V";
  sessionId: string;
  run: number;
  durationMs: number;
  raw: string;
  parseError?: string;
  totalGrammarPoints: number;
  unchangedOrNoneCount: number;
  matchedWrongIds: string[];
  missedWrongIds: string[];
  parsed?: SessionFeedback;
}

describe("EVAL-FEEDBACK-4 synthetic sessions integrity", () => {
  it("partitions all 28 cases into 4 sessions of 7 learner turns with mixed ok/wrong cases", () => {
    expect(SESSIONS).toHaveLength(4);
    const seen = new Set<string>();
    for (const s of SESSIONS) {
      expect(s.caseIds).toHaveLength(7);
      let wrongCount = 0;
      let okCount = 0;
      for (const cid of s.caseIds) {
        expect(seen.has(cid), `duplicate case ${cid}`).toBe(false);
        seen.add(cid);
        const item = CASE_BY_ID.get(cid);
        expect(item, `missing case ${cid}`).toBeDefined();
        if (item!.ok) okCount += 1;
        else wrongCount += 1;
      }
      expect(wrongCount).toBeGreaterThanOrEqual(4);
      expect(wrongCount).toBeLessThanOrEqual(5);
      expect(okCount).toBeGreaterThanOrEqual(2);
      expect(okCount).toBeLessThanOrEqual(3);
    }
    expect(seen.size).toBe(28);
  });
});

describe.skipIf(!RUN_EVAL)(
  "EVAL-FEEDBACK-4 live Ollama session benchmark (EVAL_FEEDBACK_SESSIONS=1)",
  () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it(
      "runs Variant G and Variant V on 4 multi-turn sessions x 3 runs each on gemma4:e2b",
      async () => {
        const tagsRes = await fetch(`${OLLAMA_ORIGIN}/api/tags`);
        expect(tagsRes.ok, "Ollama must be running at http://127.0.0.1:11434").toBe(true);
        const tagsData = (await tagsRes.json()) as { models?: Array<{ name: string }> };
        const modelNames = (tagsData.models ?? []).map((m) => m.name);
        expect(modelNames, `Ollama must have ${TARGET_MODEL} installed`).toContain(TARGET_MODEL);

        installMockBrowserStorage();
        setLLMProvider("local");
        setLocalBaseUrl(`${OLLAMA_ORIGIN}/v1`);
        setLocalModel(TARGET_MODEL);

        const outDir = path.join(os.homedir(), ".cache", "tama-test", "feedback-eval");
        fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
        fs.chmodSync(outDir, 0o700);

        const context = {
          title: "Free Practice",
          description: "General Japanese conversation practice.",
        };

        const runs: SessionRunRecord[] = [];

        for (const variant of ["G", "V"] as const) {
          for (const session of SESSIONS) {
            const messages = buildSessionMessages(session);
            const sessionCases = session.caseIds.map((id) => CASE_BY_ID.get(id)!);
            const wrongCases = sessionCases.filter((c) => !c.ok);
            const studentNormSet = new Set(sessionCases.map((c) => normalizeJa(c.ja)));

            for (let run = 1; run <= RUNS_PER_SESSION; run += 1) {
              const t0 = performance.now();
              const raw =
                variant === "G"
                  ? await generateFeedback(messages, context, "en", "en")
                  : await runVariantV(messages, context);
              const durationMs = Math.round(performance.now() - t0);

              try {
                const parsed = parseFeedbackResponse(raw);
                const matchedWrongIds = findMatchedWrongIds(parsed.grammar_points, wrongCases);
                const missedWrongIds = wrongCases
                  .map((c) => c.id)
                  .filter((id) => !matchedWrongIds.includes(id));
                const unchangedOrNoneCount = parsed.grammar_points.filter((gp) =>
                  isUnchangedOrNonePoint(gp, studentNormSet)
                ).length;

                runs.push({
                  variant,
                  sessionId: session.id,
                  run,
                  durationMs,
                  raw,
                  totalGrammarPoints: parsed.grammar_points.length,
                  unchangedOrNoneCount,
                  matchedWrongIds,
                  missedWrongIds,
                  parsed,
                });
              } catch (err) {
                runs.push({
                  variant,
                  sessionId: session.id,
                  run,
                  durationMs,
                  raw,
                  parseError: err instanceof Error ? err.message : String(err),
                  totalGrammarPoints: 0,
                  unchangedOrNoneCount: 0,
                  matchedWrongIds: [],
                  missedWrongIds: wrongCases.map((c) => c.id),
                });
              }
            }
          }
        }

        const payload = {
          timestamp: new Date().toISOString(),
          model: TARGET_MODEL,
          runsPerSession: RUNS_PER_SESSION,
          sessions: SESSIONS,
          runs,
        };
        const outPath = path.join(outDir, "sessions-latest.json");
        fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
        fs.chmodSync(outPath, 0o600);

        expect(runs).toHaveLength(24);
      },
      1_200_000
    );
  }
);
