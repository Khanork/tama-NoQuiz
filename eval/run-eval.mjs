#!/usr/bin/env node
/**
 * Tama Step A LLM Evaluation Runner.
 *
 * Benchmarks local Ollama models (via `/v1/chat/completions` and/or native `/api/chat`)
 * and optional cloud reference models (OpenRouter / Anthropic, API key from env vars only).
 *
 * Usage examples:
 *   node eval/run-eval.mjs --models llama3.2:latest,qwen3.5:4b --api both
 *   OPENROUTER_API_KEY=... node eval/run-eval.mjs --models qwen3.5:4b --cloud openrouter:anthropic/claude-sonnet-4-6
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { SCHEMAS_BY_NAME } from "./schemas.mjs";
import {
  analyzeJapaneseReply,
  analyzeVietnameseExplanation,
  checkGrammarGoldMatch,
  median,
  parseJsonOutput,
  parseNvidiaSmiCsv,
  parseOllamaPs,
  parseOllamaShow,
  validateAgainstSchema,
  validateQuizSemantics,
} from "./metrics.mjs";
import { buildBlindEvaluation } from "./blind.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = {
    models: [],
    api: "v1", // v1 | native | both
    cloud: [], // ["openrouter:anthropic/claude-sonnet-4-6"]
    convRuns: 3,
    numCtx: 4096,
    ollamaUrl: "http://127.0.0.1:11434",
    categories: null,
    outDir: null,
    timeoutMs: 120_000,
    thinking: "off", // off | default
    envLabel: "standalone",
    blindApi: "v1",
    casesPath: path.join(__dirname, "cases.json"),
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case "--models":
        args.models = next ? next.split(",").map((s) => s.trim()).filter(Boolean) : [];
        i += 1;
        break;
      case "--api":
        args.api = next;
        i += 1;
        break;
      case "--cloud":
        args.cloud = next ? next.split(",").map((s) => s.trim()).filter(Boolean) : [];
        i += 1;
        break;
      case "--conv-runs":
        args.convRuns = Math.max(1, Number(next) || 3);
        i += 1;
        break;
      case "--num-ctx":
        args.numCtx = Math.max(512, Number(next) || 4096);
        i += 1;
        break;
      case "--ollama-url":
        args.ollamaUrl = (next || "http://127.0.0.1:11434").replace(/\/+$/, "");
        i += 1;
        break;
      case "--categories":
        args.categories = next ? new Set(next.split(",").map((s) => s.trim()).filter(Boolean)) : null;
        i += 1;
        break;
      case "--out":
        args.outDir = next;
        i += 1;
        break;
      case "--timeout-ms":
        args.timeoutMs = Math.max(5000, Number(next) || 120_000);
        i += 1;
        break;
      case "--thinking":
        args.thinking = next === "default" ? "default" : "off";
        i += 1;
        break;
      case "--env-label":
        args.envLabel = next || "standalone";
        i += 1;
        break;
      case "--blind-api":
        args.blindApi = next || "v1";
        i += 1;
        break;
      case "--cases":
        args.casesPath = next;
        i += 1;
        break;
      default:
        if (flag.startsWith("-")) {
          console.error(`Unknown flag: ${flag}`);
          process.exit(1);
        }
    }
  }

  if (!["v1", "native", "both"].includes(args.api)) {
    console.error(`Invalid --api value "${args.api}". Expected v1, native, or both.`);
    process.exit(1);
  }
  return args;
}

function safeExec(cmd, cmdArgs) {
  try {
    return execFileSync(cmd, cmdArgs, { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

async function checkVoicevoxLive() {
  try {
    const res = await fetch("http://127.0.0.1:50021/version", {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok ? (await res.text()).trim() : null;
  } catch {
    return null;
  }
}

function buildPromptsForCase(evalCase, suite) {
  if (evalCase.category === "conversation") {
    const guideline = suite.jlptGuidelines[evalCase.jlpt] || suite.jlptGuidelines.N5;
    const systemPrompt = suite.conversationSystemTemplate
      .replace("{{jlpt_guideline}}", guideline)
      .replace("{{scenario_title}}", evalCase.scenarioTitle)
      .replace("{{setting}}", evalCase.setting)
      .replace("{{character_role}}", evalCase.characterRole);
    return {
      systemPrompt,
      messages: evalCase.messages,
      temperature: 0.7,
      maxTokens: 256,
      schemaObj: null,
      schemaName: null,
    };
  }

  if (evalCase.category === "grammar_correction" || evalCase.subCategory === "feedback") {
    const targetLanguage = evalCase.targetLanguage || "English";
    const systemPrompt =
      "You are a Japanese language teacher who reviews practice conversation transcripts and returns structured JSON feedback. Return ONLY valid JSON matching the schema, with no markdown fences and no extra text.";
    const userContent = `Analyze this Japanese practice conversation and return JSON feedback.

${evalCase.context}

TRANSCRIPT:
${evalCase.transcript}

Requirements:
- Write grammar explanations, vocabulary meanings, fluency_notes, topics_covered, and next_session_hint in ${targetLanguage}.
- If the student made a grammar mistake, include it in grammar_points with the exact issue, natural Japanese correction, and brief explanation.
- For every vocabulary item, "example" must be written in Japanese ONLY (no English/romaji/parentheses).
- Set source_session to "2026-01-01".
- Return ONLY a single valid JSON object matching the schema.`;
    return {
      systemPrompt,
      messages: [{ role: "user", content: userContent }],
      temperature: 0,
      maxTokens: 1536,
      schemaObj: SCHEMAS_BY_NAME.feedback,
      schemaName: "feedback",
    };
  }

  if (evalCase.subCategory === "quiz") {
    const systemPrompt =
      "You are Tama generating a standalone Japanese learning quiz. Return ONLY valid JSON matching the schema, with no markdown fences and no extra commentary.";
    const userContent = `${evalCase.prompt}

Requirements:
- Return a single valid JSON object with "reply" and "quiz" (title, instructions, questions).
- Create 3 to 5 questions. For multiple_choice, include 4 distinct options and ensure correctAnswer is copied verbatim from options.
- Use natural Japanese for prompts, options, and correctAnswer.`;
    return {
      systemPrompt,
      messages: [{ role: "user", content: userContent }],
      temperature: 0,
      maxTokens: 1536,
      schemaObj: SCHEMAS_BY_NAME.quiz,
      schemaName: "quiz",
    };
  }

  if (evalCase.category === "vietnamese_explanation") {
    const systemPrompt =
      "Bạn là gia sư tiếng Nhật cho người Việt. Hãy giải thích ngắn gọn, rõ ràng, chính xác bằng tiếng Việt tự nhiên kèm câu ví dụ tiếng Nhật chuẩn (không cần giải thích dài dòng).";
    return {
      systemPrompt,
      messages: [{ role: "user", content: evalCase.question }],
      temperature: 0.3,
      maxTokens: 512,
      schemaObj: null,
      schemaName: null,
    };
  }

  throw new Error(`Unsupported case category: ${evalCase.category}`);
}

async function unloadOllamaModel(ollamaUrl, model) {
  try {
    await fetch(`${ollamaUrl}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(10_000),
    });
    await new Promise((r) => setTimeout(r, 500));
  } catch {
    // Ignore unload errors
  }
}

async function callOllamaV1Stream({
  baseUrl,
  model,
  apiKey,
  systemPrompt,
  messages,
  temperature,
  maxTokens,
  schemaObj,
  disableThinking,
  timeoutMs,
  isOpenRouter = false,
}) {
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    temperature,
    max_tokens: maxTokens,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
  };

  if (schemaObj) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: schemaObj.name,
        strict: true,
        schema: schemaObj.schema,
      },
    };
  }

  if (disableThinking) {
    if (isOpenRouter) {
      body.reasoning = { effort: "none", exclude: true };
    } else {
      body.reasoning_effort = "none";
    }
  }

  const startedAt = performance.now();
  let firstContentAt = null;
  let firstReasoningAt = null;
  let content = "";
  let reasoning = "";
  let chunkCount = 0;
  let completionTokens = null;
  let reasoningTokens = null;
  let finishReason = null;

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText.slice(0, 300)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line || !line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;

      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }

      if (parsed.usage) {
        if (typeof parsed.usage.completion_tokens === "number") {
          completionTokens = parsed.usage.completion_tokens;
        }
        const rTok =
          parsed.usage.completion_tokens_details?.reasoning_tokens ??
          parsed.usage.reasoning_tokens;
        if (typeof rTok === "number") {
          reasoningTokens = rTok;
        }
      }

      const choice = parsed.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta ?? {};
      const rChunk = delta.reasoning ?? delta.reasoning_content ?? "";
      if (rChunk) {
        if (firstReasoningAt === null) firstReasoningAt = performance.now();
        reasoning += rChunk;
      }
      if (delta.content) {
        if (firstContentAt === null) firstContentAt = performance.now();
        content += delta.content;
        chunkCount += 1;
      }
    }
  }

  const endedAt = performance.now();
  const totalMs = Math.round(endedAt - startedAt);
  const ttftMs = firstContentAt !== null ? Math.round(firstContentAt - startedAt) : totalMs;
  const firstAnyAt = firstReasoningAt !== null && (firstContentAt === null || firstReasoningAt < firstContentAt)
    ? firstReasoningAt
    : firstContentAt;
  const genDurationSec =
    firstAnyAt !== null ? Math.max(0.01, (endedAt - firstAnyAt) / 1000) : Math.max(0.01, totalMs / 1000);
  const effectiveTokens = completionTokens ?? chunkCount;
  const tokensPerSec =
    effectiveTokens > 0 ? Math.round((effectiveTokens / genDurationSec) * 10) / 10 : null;

  return {
    text: content,
    reasoningChars: reasoning.length,
    reasoningTokens,
    ttftMs,
    totalMs,
    completionTokens: effectiveTokens,
    tokensPerSec,
    finishReason,
  };
}

async function callOllamaNativeStream({
  ollamaUrl,
  model,
  systemPrompt,
  messages,
  temperature,
  maxTokens,
  numCtx,
  schemaObj,
  disableThinking,
  timeoutMs,
}) {
  const url = `${ollamaUrl.replace(/\/+$/, "")}/api/chat`;
  const body = {
    model,
    stream: true,
    messages: [{ role: "system", content: systemPrompt }, ...messages],
    options: {
      num_ctx: numCtx,
      temperature,
      num_predict: maxTokens,
    },
  };

  if (schemaObj) {
    body.format = schemaObj.schema;
  }
  if (disableThinking) {
    body.think = false;
  }

  const startedAt = performance.now();
  let firstContentAt = null;
  let content = "";
  let reasoning = "";
  let evalCount = null;
  let evalDurationNs = null;
  let finishReason = null;

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText.slice(0, 300)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line) continue;

      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }

      if (parsed.message?.thinking) {
        reasoning += parsed.message.thinking;
      }
      if (parsed.message?.content) {
        if (firstContentAt === null) firstContentAt = performance.now();
        content += parsed.message.content;
      }
      if (parsed.done) {
        if (typeof parsed.eval_count === "number") evalCount = parsed.eval_count;
        if (typeof parsed.eval_duration === "number") evalDurationNs = parsed.eval_duration;
        finishReason = parsed.done_reason ?? "stop";
      }
    }
  }

  const endedAt = performance.now();
  const totalMs = Math.round(endedAt - startedAt);
  const ttftMs = firstContentAt !== null ? Math.round(firstContentAt - startedAt) : totalMs;
  const tokensPerSec =
    evalCount && evalDurationNs && evalDurationNs > 0
      ? Math.round((evalCount / (evalDurationNs / 1e9)) * 10) / 10
      : null;

  return {
    text: content,
    reasoningChars: reasoning.length,
    reasoningTokens: null,
    ttftMs,
    totalMs,
    completionTokens: evalCount,
    tokensPerSec,
    finishReason,
  };
}

async function callAnthropicStream({
  model,
  apiKey,
  systemPrompt,
  messages,
  temperature,
  maxTokens,
  timeoutMs,
}) {
  const startedAt = performance.now();
  let firstContentAt = null;
  let content = "";
  let completionTokens = null;
  let finishReason = null;

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature,
      stream: true,
      system: systemPrompt,
      messages,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status}: ${errText.slice(0, 300)}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx).trim();
      buffer = buffer.slice(newlineIdx + 1);
      if (!line.startsWith("data:")) continue;
      let parsed;
      try {
        parsed = JSON.parse(line.slice(5).trim());
      } catch {
        continue;
      }
      if (parsed.type === "content_block_delta" && parsed.delta?.type === "text_delta") {
        if (firstContentAt === null) firstContentAt = performance.now();
        content += parsed.delta.text;
      } else if (parsed.type === "message_delta") {
        if (parsed.delta?.stop_reason) finishReason = parsed.delta.stop_reason;
        if (typeof parsed.usage?.output_tokens === "number") {
          completionTokens = parsed.usage.output_tokens;
        }
      }
    }
  }

  const endedAt = performance.now();
  const totalMs = Math.round(endedAt - startedAt);
  const ttftMs = firstContentAt !== null ? Math.round(firstContentAt - startedAt) : totalMs;
  const genDurationSec =
    firstContentAt !== null
      ? Math.max(0.01, (endedAt - firstContentAt) / 1000)
      : Math.max(0.01, totalMs / 1000);
  const tokensPerSec =
    completionTokens && completionTokens > 0
      ? Math.round((completionTokens / genDurationSec) * 10) / 10
      : null;

  return {
    text: content,
    reasoningChars: 0,
    reasoningTokens: null,
    ttftMs,
    totalMs,
    completionTokens,
    tokensPerSec,
    finishReason,
  };
}

function evaluateAttempt(evalCase, promptSpec, rawResult) {
  const base = {
    text: rawResult.text,
    ttftMs: rawResult.ttftMs,
    totalMs: rawResult.totalMs,
    completionTokens: rawResult.completionTokens,
    tokensPerSec: rawResult.tokensPerSec,
    reasoningChars: rawResult.reasoningChars,
    reasoningTokens: rawResult.reasoningTokens,
    finishReason: rawResult.finishReason,
    error: null,
  };

  if (evalCase.category === "conversation") {
    return {
      ...base,
      jp: analyzeJapaneseReply(rawResult.text),
    };
  }

  if (evalCase.category === "vietnamese_explanation") {
    return {
      ...base,
      vi: analyzeVietnameseExplanation(rawResult.text),
    };
  }

  if (evalCase.category === "grammar_correction" || evalCase.category === "structured_json") {
    const jsonCheck = parseJsonOutput(rawResult.text);
    const schemaValidation = jsonCheck.parsed
      ? validateAgainstSchema(jsonCheck.parsed, promptSpec.schemaObj.schema)
      : { valid: false, errors: [jsonCheck.parseError || "Invalid JSON"] };
    const quizSemantics =
      promptSpec.schemaName === "quiz" && jsonCheck.parsed
        ? validateQuizSemantics(jsonCheck.parsed)
        : null;
    const grammarGold =
      evalCase.category === "grammar_correction" && jsonCheck.parsed
        ? checkGrammarGoldMatch(jsonCheck.parsed, evalCase.goldPatterns)
        : null;

    return {
      ...base,
      json: {
        strictRawJson: jsonCheck.strictRawJson,
        usedFenceStrip: jsonCheck.usedFenceStrip,
        parseError: jsonCheck.parseError,
        schemaValid: schemaValidation.valid,
        schemaErrors: schemaValidation.errors.slice(0, 5),
        quizSemanticValid: quizSemantics ? quizSemantics.valid : null,
        quizSemanticErrors: quizSemantics ? quizSemantics.errors.slice(0, 5) : [],
        grammarGoldMatched: grammarGold ? grammarGold.matched : null,
        grammarMatchedPattern: grammarGold ? grammarGold.matchedPattern : null,
      },
    };
  }

  return base;
}

function summarizeModelRun(run) {
  const allAttempts = Object.values(run.resultsByCaseId).flat();
  const okAttempts = allAttempts.filter((a) => !a.error);
  const convAttempts = [];
  const jsonAttempts = [];
  const gramAttempts = [];
  const viAttempts = [];

  for (const [caseId, attempts] of Object.entries(run.resultsByCaseId)) {
    if (caseId.startsWith("conv-")) convAttempts.push(...attempts);
    else if (caseId.startsWith("gram-")) gramAttempts.push(...attempts);
    else if (caseId.startsWith("json-")) jsonAttempts.push(...attempts);
    else if (caseId.startsWith("vi-")) viAttempts.push(...attempts);
  }

  const allJson = [...gramAttempts, ...jsonAttempts];
  const pct = (num, den) => (den === 0 ? "n/a" : `${Math.round((num / den) * 100)}% (${num}/${den})`);

  const convClean = convAttempts.filter((a) => a.jp?.isCleanJapanese).length;
  const convRomaji = convAttempts.filter((a) => a.jp?.hasRomajiOrEnglish).length;
  const convReadingLeak = convAttempts.filter((a) => a.jp?.hasParentheticalReading).length;
  const thinkLeaked = allAttempts.filter(
    (a) => (a.reasoningChars ?? 0) > 0 || a.jp?.hasThinkLeak || a.vi?.hasThinkLeak
  ).length;
  const jsonSchemaPass = allJson.filter(
    (a) => a.json?.schemaValid && (a.json.quizSemanticValid === null || a.json.quizSemanticValid)
  ).length;
  const jsonStrictRaw = allJson.filter((a) => a.json?.strictRawJson).length;
  const gramGoldPass = gramAttempts.filter((a) => a.json?.grammarGoldMatched).length;
  const viPass = viAttempts.filter((a) => a.vi?.passesBasicCheck).length;

  return {
    runId: run.runId,
    model: run.model,
    api: run.api,
    quantization: run.showInfo?.quantization ?? "n/a",
    parameters: run.showInfo?.parameters ?? "n/a",
    processor: run.psInfo?.processor ?? "n/a",
    is100PercentGpu: run.psInfo?.is100PercentGpu ?? null,
    context: run.psInfo?.context ?? "n/a",
    ollamaSize: run.psInfo?.size ?? "n/a",
    vramUsedMiB: run.nvidiaSmi?.memoryUsedMiB ?? null,
    vramTotalMiB: run.nvidiaSmi?.memoryTotalMiB ?? null,
    medianTtftMs: median(okAttempts.map((a) => a.ttftMs)),
    medianConvTtftMs: median(convAttempts.filter((a) => !a.error).map((a) => a.ttftMs)),
    medianTokPerSec: median(okAttempts.map((a) => a.tokensPerSec)),
    errorCount: allAttempts.length - okAttempts.length,
    totalAttempts: allAttempts.length,
    convCleanPct: pct(convClean, convAttempts.length),
    convRomajiLeakPct: pct(convRomaji, convAttempts.length),
    convReadingLeakPct: pct(convReadingLeak, convAttempts.length),
    thinkLeakPct: pct(thinkLeaked, allAttempts.length),
    jsonSchemaPassPct: pct(jsonSchemaPass, allJson.length),
    jsonStrictRawPct: pct(jsonStrictRaw, allJson.length),
    gramGoldPassPct: pct(gramGoldPass, gramAttempts.length),
    viBasicPassPct: pct(viPass, viAttempts.length),
  };
}

function renderSummaryMarkdown(report) {
  const lines = [];
  lines.push(`# Kết quả Benchmark Bước A (${report.environment.envLabel})`);
  lines.push("");
  lines.push(`- **Thời gian chạy:** ${report.generatedAt}`);
  lines.push(`- **Ollama version:** ${report.environment.ollamaVersion || "n/a"}`);
  lines.push(`- **GPU:** ${report.environment.baselineGpu?.gpuName || "n/a"} (${report.environment.baselineGpu?.memoryTotalMiB ?? "?"} MiB)`);
  lines.push(`- **VOICEVOX đang chạy:** ${report.environment.voicevoxVersion ? `Có (${report.environment.voicevoxVersion})` : "Không"}`);
  lines.push(`- **Cấu hình:** \`num_ctx=${report.config.numCtx}\`, hội thoại \`${report.config.convRuns} lần/case\` (temp 0.7), JSON \`temp 0\`, thinking=\`${report.config.thinking}\``);
  lines.push("");
  lines.push("## Bảng tổng hợp tự động");
  lines.push("");
  lines.push("| Model | API | Quant | Ctx | CPU/GPU (`ollama ps`) | VRAM (MiB) | TTFT hội thoại (ms) | Tốc độ (tok/s) | JSON đúng schema | Sửa ngữ pháp khớp gold | Hội thoại sạch JP | Lọt romaji/EN | Lọt thinking | Giải thích VI |");
  lines.push("| --- | --- | --- | ---: | --- | --- | ---: | ---: | --- | --- | --- | --- | --- | --- |");

  for (const s of report.summaries) {
    const vram = s.vramUsedMiB !== null ? `${s.vramUsedMiB}/${s.vramTotalMiB}` : "n/a";
    lines.push(
      `| \`${s.model}\` | \`${s.api}\` | ${s.quantization} | ${s.context} | ${s.processor} | ${vram} | ${s.medianConvTtftMs ?? "n/a"} | ${s.medianTokPerSec ?? "n/a"} | ${s.jsonSchemaPassPct} | ${s.gramGoldPassPct} | ${s.convCleanPct} | ${s.convRomajiLeakPct} | ${s.thinkLeakPct} | ${s.viBasicPassPct} |`
    );
  }
  lines.push("");
  return lines.join("\n");
}

async function runSingleTarget({ target, cases, suite, args, prevLocalModel }) {
  const runId = `${target.kind}:${target.model}:${target.api}`;
  console.log(`\n=== Running ${runId} ===`);

  let showInfo = null;
  let psInfo = null;
  let nvidiaSmi = null;

  if (target.kind === "ollama") {
    if (prevLocalModel) {
      await unloadOllamaModel(args.ollamaUrl, prevLocalModel);
    }
    showInfo = parseOllamaShow(safeExec("ollama", ["show", target.model]));
    const warmupTimeoutMs = Math.max(args.timeoutMs, 180_000);

    // Warm up the model once so ollama ps and nvidia-smi capture real loaded GPU/CPU allocation
    try {
      if (target.api === "native") {
        await callOllamaNativeStream({
          ollamaUrl: args.ollamaUrl,
          model: target.model,
          systemPrompt: "Reply briefly in Japanese.",
          messages: [{ role: "user", content: "こんにちは" }],
          temperature: 0,
          maxTokens: 16,
          numCtx: args.numCtx,
          schemaObj: null,
          disableThinking: args.thinking === "off",
          timeoutMs: warmupTimeoutMs,
        });
      } else {
        await callOllamaV1Stream({
          baseUrl: `${args.ollamaUrl}/v1`,
          model: target.model,
          apiKey: null,
          systemPrompt: "Reply briefly in Japanese.",
          messages: [{ role: "user", content: "こんにちは" }],
          temperature: 0,
          maxTokens: 16,
          schemaObj: null,
          disableThinking: args.thinking === "off",
          timeoutMs: warmupTimeoutMs,
        });
      }
      psInfo = parseOllamaPs(safeExec("ollama", ["ps"]), target.model);
      nvidiaSmi = parseNvidiaSmiCsv(
        safeExec("nvidia-smi", [
          "--query-gpu=name,memory.total,memory.used,memory.free",
          "--format=csv,noheader",
        ])
      );
      console.log(
        `  Loaded: quant=${showInfo.quantization ?? "?"} | ollama ps=${psInfo?.processor ?? "?"} (size=${psInfo?.size ?? "?"}, ctx=${psInfo?.context ?? "?"}) | VRAM=${nvidiaSmi?.memoryUsedMiB ?? "?"}/${nvidiaSmi?.memoryTotalMiB ?? "?"} MiB`
      );
    } catch (err) {
      console.error(`  Warm-up failed for ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const resultsByCaseId = {};

  for (const evalCase of cases) {
    const promptSpec = buildPromptsForCase(evalCase, suite);
    const repeatCount = evalCase.category === "conversation" ? args.convRuns : 1;
    const attempts = [];

    for (let r = 0; r < repeatCount; r += 1) {
      try {
        let rawResult;
        if (target.kind === "ollama" && target.api === "native") {
          rawResult = await callOllamaNativeStream({
            ollamaUrl: args.ollamaUrl,
            model: target.model,
            systemPrompt: promptSpec.systemPrompt,
            messages: promptSpec.messages,
            temperature: promptSpec.temperature,
            maxTokens: promptSpec.maxTokens,
            numCtx: args.numCtx,
            schemaObj: promptSpec.schemaObj,
            disableThinking: args.thinking === "off",
            timeoutMs: args.timeoutMs,
          });
        } else if (target.kind === "ollama" && target.api === "v1") {
          rawResult = await callOllamaV1Stream({
            baseUrl: `${args.ollamaUrl}/v1`,
            model: target.model,
            apiKey: null,
            systemPrompt: promptSpec.systemPrompt,
            messages: promptSpec.messages,
            temperature: promptSpec.temperature,
            maxTokens: promptSpec.maxTokens,
            schemaObj: promptSpec.schemaObj,
            disableThinking: args.thinking === "off",
            timeoutMs: args.timeoutMs,
          });
        } else if (target.kind === "openrouter") {
          rawResult = await callOllamaV1Stream({
            baseUrl: "https://openrouter.ai/api/v1",
            model: target.model,
            apiKey: target.apiKey,
            systemPrompt: promptSpec.systemPrompt,
            messages: promptSpec.messages,
            temperature: promptSpec.temperature,
            maxTokens: promptSpec.maxTokens,
            schemaObj: promptSpec.schemaObj,
            disableThinking: args.thinking === "off",
            timeoutMs: args.timeoutMs,
            isOpenRouter: true,
          });
        } else if (target.kind === "anthropic") {
          rawResult = await callAnthropicStream({
            model: target.model,
            apiKey: target.apiKey,
            systemPrompt: promptSpec.systemPrompt,
            messages: promptSpec.messages,
            temperature: promptSpec.temperature,
            maxTokens: promptSpec.maxTokens,
            timeoutMs: args.timeoutMs,
          });
        }

        attempts.push(evaluateAttempt(evalCase, promptSpec, rawResult));
      } catch (err) {
        attempts.push({
          text: "",
          ttftMs: null,
          totalMs: null,
          completionTokens: null,
          tokensPerSec: null,
          reasoningChars: 0,
          reasoningTokens: null,
          finishReason: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    resultsByCaseId[evalCase.id] = attempts;
    const sample = attempts[0];
    const tag = sample.error
      ? `ERR(${sample.error.slice(0, 40)})`
      : evalCase.category === "conversation"
        ? `clean=${attempts.filter((a) => a.jp?.isCleanJapanese).length}/${attempts.length} ttft=${sample.ttftMs}ms ${sample.tokensPerSec ?? "?"}t/s`
        : evalCase.category === "vietnamese_explanation"
          ? `vi=${sample.vi?.passesBasicCheck ? "OK" : "FAIL"} ttft=${sample.ttftMs}ms`
          : `schema=${sample.json?.schemaValid ? "OK" : "FAIL"}${sample.json?.grammarGoldMatched !== null ? ` gold=${sample.json.grammarGoldMatched ? "OK" : "MISS"}` : ""} ttft=${sample.ttftMs}ms`;
    console.log(`  [${evalCase.id}] ${tag}`);
  }

  return {
    runId,
    kind: target.kind,
    model: target.model,
    api: target.api,
    quantization: showInfo?.quantization ?? null,
    showInfo,
    psInfo,
    nvidiaSmi,
    resultsByCaseId,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const suite = JSON.parse(fs.readFileSync(args.casesPath, "utf8"));
  const cases = args.categories
    ? suite.cases.filter((c) => args.categories.has(c.category))
    : suite.cases;

  const targets = [];
  const apiModes = args.api === "both" ? ["v1", "native"] : [args.api];

  for (const model of args.models) {
    for (const api of apiModes) {
      targets.push({ kind: "ollama", model, api });
    }
  }

  for (const cloudSpec of args.cloud) {
    const colonIdx = cloudSpec.indexOf(":");
    if (colonIdx <= 0) {
      console.error(`Invalid --cloud format "${cloudSpec}". Use openrouter:<model> or anthropic:<model>.`);
      process.exit(1);
    }
    const provider = cloudSpec.slice(0, colonIdx).toLowerCase();
    const model = cloudSpec.slice(colonIdx + 1);
    if (provider === "openrouter") {
      const apiKey = process.env.OPENROUTER_API_KEY;
      if (!apiKey) {
        console.error("OPENROUTER_API_KEY environment variable is required for openrouter cloud target.");
        process.exit(1);
      }
      targets.push({ kind: "openrouter", model, api: "openrouter-v1", apiKey });
    } else if (provider === "anthropic") {
      const apiKey = process.env.ANTHROPIC_API_KEY;
      if (!apiKey) {
        console.error("ANTHROPIC_API_KEY environment variable is required for anthropic cloud target.");
        process.exit(1);
      }
      targets.push({ kind: "anthropic", model, api: "anthropic-messages", apiKey });
    } else {
      console.error(`Unsupported cloud provider "${provider}". Use openrouter or anthropic.`);
      process.exit(1);
    }
  }

  if (targets.length === 0) {
    console.error("No models specified. Pass --models <m1,m2> and/or --cloud <provider:model>.");
    process.exit(1);
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = args.outDir || path.join(__dirname, "results", `${timestamp}-${args.envLabel}`);
  fs.mkdirSync(outDir, { recursive: true });

  const environment = {
    envLabel: args.envLabel,
    ollamaVersion: safeExec("ollama", ["--version"]),
    baselineGpu: parseNvidiaSmiCsv(
      safeExec("nvidia-smi", [
        "--query-gpu=name,memory.total,memory.used,memory.free",
        "--format=csv,noheader",
      ])
    ),
    voicevoxVersion: await checkVoicevoxLive(),
  };

  const runs = [];
  let prevLocalModel = null;

  for (const target of targets) {
    const run = await runSingleTarget({ target, cases, suite, args, prevLocalModel });
    if (target.kind === "ollama") prevLocalModel = target.model;
    runs.push(run);
  }

  const summaries = runs.map(summarizeModelRun);
  const report = {
    generatedAt: new Date().toISOString(),
    config: {
      api: args.api,
      convRuns: args.convRuns,
      numCtx: args.numCtx,
      thinking: args.thinking,
      caseCount: cases.length,
    },
    environment,
    summaries,
    runs,
  };

  fs.writeFileSync(path.join(outDir, "raw-results.json"), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, "summary.md"), renderSummaryMarkdown(report));

  // Build blind sheet using the preferred API mode per local model + all cloud runs
  const blindRuns = runs.filter((r) => r.kind !== "ollama" || args.api !== "both" || r.api === args.blindApi);
  if (blindRuns.length > 0) {
    const blind = buildBlindEvaluation({ cases, modelRuns: blindRuns });
    fs.writeFileSync(path.join(outDir, "blind-eval.md"), blind.markdown);
    fs.writeFileSync(path.join(outDir, "blind-key.json"), JSON.stringify(blind.key, null, 2));
  }

  console.log(`\nSaved benchmark outputs to: ${outDir}`);
  console.log(renderSummaryMarkdown(report));
}

main().catch((err) => {
  console.error("Fatal eval error:", err);
  process.exit(1);
});
