#!/usr/bin/env node
/**
 * Real before/after latency benchmark for Phase 2.1 (LLM SSE streaming + sentence TTS):
 * Measures time from LLM request start to first sentence WAV ready to play:
 *   - BEFORE: non-streaming /v1/chat/completions -> unbounded parallel VOICEVOX synthesis
 *   - AFTER:  SSE streaming /v1/chat/completions -> immediate sentence-1 VOICEVOX synthesis
 *             with concurrency capped at 2
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { median } from "./metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OLLAMA_URL = "http://127.0.0.1:11434/v1/chat/completions";
const VOICEVOX_URL = "http://127.0.0.1:50021";
const MODEL = process.argv[2] || "gemma4:e2b";
const SPEAKER_ID = 2;

const SENTENCE_END_RE = /[。！？!?]/;
const TRAILING_ATTACH_RE = /[。！？!?」』）)"”’】》〕\]]/;
const HAS_SPEAKABLE_RE = /[\p{L}\p{N}]/u;

function createSplitter() {
  let buffer = "";
  let consumeLeadingClosers = false;

  return {
    push(delta) {
      if (!delta) return [];
      buffer += delta;
      const out = [];
      if (consumeLeadingClosers) {
        let skip = 0;
        while (skip < buffer.length && (TRAILING_ATTACH_RE.test(buffer[skip]) || /\s/.test(buffer[skip]))) {
          skip += 1;
        }
        if (skip > 0) buffer = buffer.slice(skip);
        if (buffer.length > 0) consumeLeadingClosers = false;
      }
      let idx = 0;
      while (idx < buffer.length) {
        if (SENTENCE_END_RE.test(buffer[idx])) {
          let end = idx + 1;
          while (end < buffer.length && TRAILING_ATTACH_RE.test(buffer[end])) end += 1;
          const candidate = buffer.slice(0, end).trim();
          buffer = buffer.slice(end);
          idx = 0;
          if (candidate && HAS_SPEAKABLE_RE.test(candidate)) {
            out.push(candidate);
            consumeLeadingClosers = buffer.length === 0;
          }
          continue;
        }
        idx += 1;
      }
      return out;
    },
    flush() {
      const rem = buffer.trim();
      buffer = "";
      return rem && HAS_SPEAKABLE_RE.test(rem) ? [rem] : [];
    },
  };
}

async function isVoicevoxAlive() {
  try {
    const r = await fetch(`${VOICEVOX_URL}/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function ensureVoicevox() {
  if (await isVoicevoxAlive()) {
    return { spawned: null };
  }
  const vvPath = path.join(
    os.homedir(),
    ".local/share/com.tama.desktop/engines/voicevox/linux-cpu-x64/run"
  );
  if (!fs.existsSync(vvPath)) {
    throw new Error(`VOICEVOX not found at ${vvPath}`);
  }
  const vvDir = path.dirname(vvPath);
  const proc = spawn(vvPath, ["--host", "127.0.0.1"], {
    cwd: vvDir,
    env: { ...process.env, LD_LIBRARY_PATH: vvDir },
    stdio: "ignore",
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await isVoicevoxAlive()) return { spawned: proc };
    await new Promise((r) => setTimeout(r, 400));
  }
  proc.kill("SIGTERM");
  throw new Error("VOICEVOX startup timed out");
}

async function synthesizeSentence(text) {
  const qRes = await fetch(
    `${VOICEVOX_URL}/audio_query?text=${encodeURIComponent(text)}&speaker=${SPEAKER_ID}`,
    { method: "POST", signal: AbortSignal.timeout(30_000) }
  );
  if (!qRes.ok) throw new Error(`audio_query HTTP ${qRes.status}`);
  const queryJson = await qRes.text();
  const sRes = await fetch(`${VOICEVOX_URL}/synthesis?speaker=${SPEAKER_ID}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: queryJson,
    signal: AbortSignal.timeout(30_000),
  });
  if (!sRes.ok) throw new Error(`synthesis HTTP ${sRes.status}`);
  const buf = await sRes.arrayBuffer();
  return buf.byteLength;
}

const PROMPTS = [
  {
    id: "hobbies",
    messages: [
      {
        role: "system",
        content:
          "You are a friendly Japanese conversation partner at JLPT N4 level. Respond naturally in 3 short Japanese sentences only. No romaji or English.",
      },
      { role: "user", content: "私の趣味は漫画を読むことです。昨日、モンスターを読みました。" },
    ],
  },
  {
    id: "cafe",
    messages: [
      {
        role: "system",
        content:
          "You are a friendly cafe clerk in Tokyo at JLPT N5 level. Respond naturally in 2-3 short Japanese sentences only. No romaji or English.",
      },
      { role: "user", content: "すみません、アイスコーヒーをひとつください。おすすめのケーキもありますか。" },
    ],
  },
  {
    id: "kyoto",
    messages: [
      {
        role: "system",
        content:
          "You are a coworker from Kyoto at JLPT N3 level. Respond naturally in 3 short Japanese sentences only. No romaji or English.",
      },
      { role: "user", content: "来週京都に旅行するんですが、あまり混んでいないおすすめの場所はありますか。" },
    ],
  },
  {
    id: "doctor",
    messages: [
      {
        role: "system",
        content:
          "You are a kind doctor at a clinic in Japan at JLPT N4 level. Respond naturally in 3 short Japanese sentences only. No romaji or English.",
      },
      { role: "user", content: "昨日の夜からのどが痛くて、今朝少し熱もありました。" },
    ],
  },
  {
    id: "weekend",
    messages: [
      {
        role: "system",
        content:
          "You are a friendly Japanese college student at JLPT N4 level. Respond naturally in 3 short Japanese sentences only. No romaji or English.",
      },
      { role: "user", content: "週末は友達と公園に行ってピクニックをする予定です。" },
    ],
  },
];

async function runBefore(prompt) {
  const t0 = performance.now();
  const res = await fetch(OLLAMA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      temperature: 0,
      max_tokens: 200,
      reasoning_effort: "none",
      messages: prompt.messages,
    }),
  });
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content?.trim() ?? "";
  const llmDoneMs = Math.round(performance.now() - t0);

  const splitter = createSplitter();
  const sentences = [...splitter.push(text), ...splitter.flush()];
  // Old behavior: fire ALL sentences simultaneously with unbounded concurrency
  const synthPromises = sentences.map((s) =>
    synthesizeSentence(s).then(() => Math.round(performance.now() - t0))
  );
  const firstAudioReadyMs = await synthPromises[0];
  await Promise.all(synthPromises);
  const allAudioReadyMs = Math.round(performance.now() - t0);

  return {
    sentences: sentences.length,
    chars: text.length,
    llmDoneMs,
    firstAudioReadyMs,
    allAudioReadyMs,
  };
}

async function runAfter(prompt) {
  const t0 = performance.now();
  const res = await fetch(OLLAMA_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      temperature: 0,
      max_tokens: 200,
      reasoning_effort: "none",
      messages: prompt.messages,
    }),
  });

  const splitter = createSplitter();
  const pending = [];
  const synthPromises = [];
  let inFlight = 0;
  let firstTokenMs = null;
  let firstSentenceLlmMs = null;
  let fullText = "";

  const pump = () => {
    while (inFlight < 2 && pending.length > 0) {
      const item = pending.shift();
      inFlight += 1;
      synthesizeSentence(item.text)
        .then(() => item.resolve(Math.round(performance.now() - t0)))
        .catch(item.reject)
        .finally(() => {
          inFlight -= 1;
          pump();
        });
    }
  };

  const enqueue = (sentence) => {
    if (firstSentenceLlmMs === null) {
      firstSentenceLlmMs = Math.round(performance.now() - t0);
    }
    const p = new Promise((resolve, reject) => {
      pending.push({ text: sentence, resolve, reject });
    });
    synthPromises.push(p);
    pump();
  };

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload);
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          if (firstTokenMs === null) firstTokenMs = Math.round(performance.now() - t0);
          fullText += delta;
          for (const s of splitter.push(delta)) enqueue(s);
        }
      } catch {
        // ignore
      }
    }
  }
  for (const s of splitter.flush()) enqueue(s);
  const llmDoneMs = Math.round(performance.now() - t0);

  const firstAudioReadyMs = await synthPromises[0];
  await Promise.all(synthPromises);
  const allAudioReadyMs = Math.round(performance.now() - t0);

  return {
    sentences: synthPromises.length,
    chars: fullText.trim().length,
    firstTokenMs,
    firstSentenceLlmMs,
    llmDoneMs,
    firstAudioReadyMs,
    allAudioReadyMs,
  };
}

async function main() {
  const { spawned } = await ensureVoicevox();
  try {
    // Warm up both LLM and VOICEVOX once
    await synthesizeSentence("こんにちは。");
    await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        stream: false,
        temperature: 0,
        max_tokens: 20,
        reasoning_effort: "none",
        messages: [{ role: "user", content: "こんにちは" }],
      }),
    });

    const rows = [];
    for (const p of PROMPTS) {
      const before = await runBefore(p);
      const after = await runAfter(p);
      const savedMs = before.firstAudioReadyMs - after.firstAudioReadyMs;
      const savedPct = Math.round((savedMs / before.firstAudioReadyMs) * 100);
      rows.push({ id: p.id, before, after, savedMs, savedPct });
      console.log(
        `[${p.id}] sentences=${after.sentences} chars=${after.chars} | ` +
          `BEFORE firstAudio=${before.firstAudioReadyMs}ms (llm=${before.llmDoneMs}ms) | ` +
          `AFTER firstToken=${after.firstTokenMs}ms s1Llm=${after.firstSentenceLlmMs}ms firstAudio=${after.firstAudioReadyMs}ms | ` +
          `delta=-${savedMs}ms (-${savedPct}%)`
      );
    }

    const summary = {
      model: MODEL,
      medianBeforeFirstAudioMs: median(rows.map((r) => r.before.firstAudioReadyMs)),
      medianAfterFirstAudioMs: median(rows.map((r) => r.after.firstAudioReadyMs)),
      medianAfterFirstTokenMs: median(rows.map((r) => r.after.firstTokenMs)),
      medianBeforeAllAudioMs: median(rows.map((r) => r.before.allAudioReadyMs)),
      medianAfterAllAudioMs: median(rows.map((r) => r.after.allAudioReadyMs)),
      rows,
    };
    const outDir = path.join(__dirname, "results", "phase-2-1-streaming");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify(summary, null, 2));
    console.log("\n=== MEDIAN SUMMARY ===");
    console.log(
      `First text visible:  BEFORE ${median(rows.map((r) => r.before.llmDoneMs))}ms -> AFTER ${summary.medianAfterFirstTokenMs}ms`
    );
    console.log(
      `First audio ready:   BEFORE ${summary.medianBeforeFirstAudioMs}ms -> AFTER ${summary.medianAfterFirstAudioMs}ms ` +
        `(-${summary.medianBeforeFirstAudioMs - summary.medianAfterFirstAudioMs}ms / -${Math.round(
          ((summary.medianBeforeFirstAudioMs - summary.medianAfterFirstAudioMs) /
            summary.medianBeforeFirstAudioMs) *
            100
        )}%)`
    );
    console.log(
      `All audio ready:     BEFORE ${summary.medianBeforeAllAudioMs}ms -> AFTER ${summary.medianAfterAllAudioMs}ms`
    );
  } finally {
    if (spawned) {
      try {
        spawned.kill("SIGTERM");
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 1000));
      try {
        if (spawned.exitCode === null) spawned.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
