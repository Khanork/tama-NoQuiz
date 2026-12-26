import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateFeedback,
  setLLMProvider,
  setLocalBaseUrl,
  setLocalModel,
} from "@/services/claude";
import { parseFeedbackResponse } from "@/services/feedback-parser";
import type { GrammarPoint, Message, SessionFeedback } from "@/types";
import { installMockBrowserStorage } from "../helpers/browser-env";
import rawCases from "./feedback-cases.json";

export interface FeedbackEvalCase {
  id: string;
  ja: string;
  ok: boolean;
  gold?: string;
  alt?: string[];
  cat?: string;
}

const EVAL_CASES = rawCases as FeedbackEvalCase[];
const RUN_EVAL = process.env.EVAL_FEEDBACK === "1";
const OLLAMA_ORIGIN = "http://127.0.0.1:11434";
const TARGET_MODEL = "gemma4:e2b";
const RUNS_PER_CASE = 3;

const PUNCT_AND_SPACE_RE = /[\s\u3000。、．，,.!！?？「」『』（）()・…〜~"'`]+/g;

function normalizeJa(text: string): string {
  return text.replace(PUNCT_AND_SPACE_RE, "").trim();
}

const NATURALNESS_ONLY_RE =
  /(more natural|sounds? (a bit )?(more )?natural|stylistic|naturalness|already (grammatically )?correct|grammatically correct|no (genuine |grammar )?error|no mistake|optional nuance|polite alternative)/i;

function classifyFeedbackPoint(
  point: GrammarPoint,
  originalJa: string
): "ignored-asr" | "naturalness-only" | "error" {
  if (point.possible_asr_error === true) return "ignored-asr";
  const issue = point.issue.trim();
  const correction = point.correction.trim();
  const explanation = point.explanation.trim();
  if (!issue && !correction) return "naturalness-only";

  const combinedMeta = `${issue} ${explanation}`;
  if (
    NATURALNESS_ONLY_RE.test(combinedMeta) &&
    !/\b(incorrect|wrong|error|mistake|ungrammatical|should be|cannot|must be|invalid)\b/i.test(
      combinedMeta
    )
  ) {
    return "naturalness-only";
  }

  // If the "correction" is identical to the original sentence after normalization,
  // check whether the explanation explicitly says no error exists.
  if (
    correction &&
    normalizeJa(correction) === normalizeJa(originalJa) &&
    /(correct|no error|no mistake|natural)/i.test(combinedMeta)
  ) {
    return "naturalness-only";
  }

  return "error";
}

function matchesGoldOrAlt(
  points: readonly GrammarPoint[],
  item: FeedbackEvalCase
): boolean {
  if (!item.gold) return false;
  const targets = [item.gold, ...(item.alt ?? [])].map(normalizeJa).filter(Boolean);
  if (targets.length === 0) return false;

  return points.some((gp) => {
    if (gp.possible_asr_error === true) return false;
    const normCorr = normalizeJa(gp.correction);
    return targets.some((target) => normCorr === target);
  });
}

interface MeasureARun {
  run: number;
  durationMs: number;
  raw: string;
  parseError?: string;
  grammarPointsCount: number;
  reportedError: boolean;
  naturalnessOnlyCount: number;
  goldMatch: boolean;
  parsed?: SessionFeedback;
}

interface MeasureBRun {
  run: number;
  durationMs: number;
  raw: string;
  hasError: boolean | null;
  unparseable: boolean;
}

interface CaseEvalRecord {
  id: string;
  ja: string;
  ok: boolean;
  gold?: string;
  alt?: string[];
  cat?: string;
  measureA: MeasureARun[];
  measureB: MeasureBRun[];
}

async function runMeasureBOnce(sentence: string): Promise<Omit<MeasureBRun, "run">> {
  const prompt = `Decide whether this Japanese sentence contains a grammar error or is clearly unnatural for a native speaker. Answer only with JSON: {"has_error": true or false}. Sentence: ${sentence}`;
  const t0 = performance.now();
  const res = await fetch(`${OLLAMA_ORIGIN}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: TARGET_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
      max_tokens: 64,
      reasoning_effort: "none",
    }),
  });
  const durationMs = Math.round(performance.now() - t0);
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Measure B HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };
  const raw = data.choices?.[0]?.message?.content ?? "";
  try {
    const parsed = JSON.parse(raw.trim()) as { has_error?: unknown };
    if (typeof parsed === "object" && parsed !== null && typeof parsed.has_error === "boolean") {
      return {
        durationMs,
        raw,
        hasError: parsed.has_error,
        unparseable: false,
      };
    }
    return {
      durationMs,
      raw,
      hasError: null,
      unparseable: true,
    };
  } catch {
    return {
      durationMs,
      raw,
      hasError: null,
      unparseable: true,
    };
  }
}

describe("EVAL-FEEDBACK-2 case bank integrity", () => {
  it("contains 28 cases (10 correct, 18 wrong) with unique ids", () => {
    expect(EVAL_CASES).toHaveLength(28);
    expect(EVAL_CASES.filter((c) => c.ok)).toHaveLength(10);
    expect(EVAL_CASES.filter((c) => !c.ok)).toHaveLength(18);
    expect(new Set(EVAL_CASES.map((c) => c.id)).size).toBe(28);
  });
});

describe.skipIf(!RUN_EVAL)("EVAL-FEEDBACK-2 live Ollama harness (EVAL_FEEDBACK=1)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it(
    "runs Measure A (generateFeedback) and Measure B (binary JSON) 3x per case on gemma4:e2b",
    async () => {
      // Verify Ollama is running and gemma4:e2b is present before starting.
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

      const records: CaseEvalRecord[] = [];
      const context = {
        title: "Free Practice",
        description: "General Japanese conversation practice.",
      };

      for (const item of EVAL_CASES) {
        const measureA: MeasureARun[] = [];
        for (let run = 1; run <= RUNS_PER_CASE; run += 1) {
          const messages: Message[] = [
            {
              id: `${item.id}-u-${run}`,
              role: "user",
              content: item.ja,
              timestamp: "2026-12-26T00:00:00.000Z",
            },
          ];
          const t0 = performance.now();
          const raw = await generateFeedback(messages, context, "en", "en");
          const durationMs = Math.round(performance.now() - t0);

          try {
            const parsed = parseFeedbackResponse(raw);
            const classifications = parsed.grammar_points.map((gp) =>
              classifyFeedbackPoint(gp, item.ja)
            );
            const reportedError = classifications.some((c) => c === "error");
            const naturalnessOnlyCount = classifications.filter(
              (c) => c === "naturalness-only"
            ).length;
            const goldMatch = matchesGoldOrAlt(parsed.grammar_points, item);

            measureA.push({
              run,
              durationMs,
              raw,
              grammarPointsCount: parsed.grammar_points.length,
              reportedError,
              naturalnessOnlyCount,
              goldMatch,
              parsed,
            });
          } catch (err) {
            measureA.push({
              run,
              durationMs,
              raw,
              parseError: err instanceof Error ? err.message : String(err),
              grammarPointsCount: 0,
              reportedError: false,
              naturalnessOnlyCount: 0,
              goldMatch: false,
            });
          }
        }

        const measureB: MeasureBRun[] = [];
        for (let run = 1; run <= RUNS_PER_CASE; run += 1) {
          const bRes = await runMeasureBOnce(item.ja);
          measureB.push({ run, ...bRes });
        }

        records.push({
          id: item.id,
          ja: item.ja,
          ok: item.ok,
          gold: item.gold,
          alt: item.alt,
          cat: item.cat,
          measureA,
          measureB,
        });
      }

      const payload = {
        timestamp: new Date().toISOString(),
        model: TARGET_MODEL,
        runsPerCase: RUNS_PER_CASE,
        totalCases: EVAL_CASES.length,
        records,
      };
      const latestPath = path.join(outDir, "latest.json");
      fs.writeFileSync(latestPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
      fs.chmodSync(latestPath, 0o600);

      expect(records).toHaveLength(28);
    },
    1_800_000
  );
});
