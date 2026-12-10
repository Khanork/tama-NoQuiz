#!/usr/bin/env node
/**
 * Concurrent load check: starts local VOICEVOX (linux-cpu-x64) and runs
 * periodic TTS synthesis in parallel with Ollama LLM inference to measure
 * real VRAM, RAM, CPU/GPU split, TTFT, and tok/s under Tama's concurrent load.
 *
 * Always terminates and reaps the spawned VOICEVOX process on exit.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { median, parseNvidiaSmiCsv, parseOllamaPs } from "./metrics.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OLLAMA_URL = "http://127.0.0.1:11434";
const VOICEVOX_URL = "http://127.0.0.1:50021";

function safeExec(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000 }).trim();
  } catch {
    return "";
  }
}

function getSystemRamMiB() {
  const out = safeExec("free", ["-m"]);
  const memLine = out.split(/\r?\n/).find((l) => l.startsWith("Mem:"));
  if (!memLine) return null;
  const parts = memLine.split(/\s+/);
  return {
    totalMiB: Number(parts[1]),
    usedMiB: Number(parts[2]),
    availableMiB: Number(parts[6]),
  };
}

function findVoicevoxBinary() {
  const candidate = path.join(
    os.homedir(),
    ".local/share/com.tama.desktop/engines/voicevox/linux-cpu-x64/run"
  );
  return fs.existsSync(candidate) ? candidate : null;
}

async function waitForVoicevox(timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${VOICEVOX_URL}/version`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return (await res.text()).trim();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("VOICEVOX did not become ready within timeout");
}

async function synthesizeVoicevox(text, speaker = 2) {
  const t0 = performance.now();
  const qRes = await fetch(
    `${VOICEVOX_URL}/audio_query?text=${encodeURIComponent(text)}&speaker=${speaker}`,
    { method: "POST", signal: AbortSignal.timeout(15_000) }
  );
  if (!qRes.ok) throw new Error(`audio_query HTTP ${qRes.status}`);
  const queryJson = await qRes.text();

  const sRes = await fetch(`${VOICEVOX_URL}/synthesis?speaker=${speaker}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: queryJson,
    signal: AbortSignal.timeout(30_000),
  });
  if (!sRes.ok) throw new Error(`synthesis HTTP ${sRes.status}`);
  const buf = await sRes.arrayBuffer();
  return { ms: Math.round(performance.now() - t0), bytes: buf.byteLength };
}

async function unloadModel(model) {
  try {
    await fetch(`${OLLAMA_URL}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, keep_alive: 0 }),
      signal: AbortSignal.timeout(10_000),
    });
    await new Promise((r) => setTimeout(r, 500));
  } catch {
    // ignore
  }
}

async function streamV1Chat(model, messages) {
  const startedAt = performance.now();
  let firstContentAt = null;
  let content = "";
  let completionTokens = null;
  let chunks = 0;

  const res = await fetch(`${OLLAMA_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: true,
      stream_options: { include_usage: true },
      temperature: 0.7,
      max_tokens: 160,
      reasoning_effort: "none",
      messages,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload);
        if (typeof parsed.usage?.completion_tokens === "number") {
          completionTokens = parsed.usage.completion_tokens;
        }
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          if (firstContentAt === null) firstContentAt = performance.now();
          content += delta;
          chunks += 1;
        }
      } catch {
        // ignore
      }
    }
  }

  const endedAt = performance.now();
  const ttftMs = firstContentAt !== null ? Math.round(firstContentAt - startedAt) : Math.round(endedAt - startedAt);
  const genSec = firstContentAt !== null ? Math.max(0.01, (endedAt - firstContentAt) / 1000) : Math.max(0.01, (endedAt - startedAt) / 1000);
  const toks = completionTokens ?? chunks;
  return {
    ttftMs,
    tokensPerSec: toks > 0 ? Math.round((toks / genSec) * 10) / 10 : null,
    chars: content.length,
  };
}

async function main() {
  const models = (process.argv[2] || "gemma4:e2b,qwen3.5:4b,hf.co/mmnga/sarashina2.2-3b-instruct-v0.1-gguf:Q4_K_M,llama3.2:latest")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const vvPath = findVoicevoxBinary();
  if (!vvPath) {
    console.error("VOICEVOX binary not found at expected Linux path.");
    process.exit(1);
  }

  const vvDir = path.dirname(vvPath);
  const vvProc = spawn(vvPath, ["--host", "127.0.0.1"], {
    cwd: vvDir,
    env: { ...process.env, LD_LIBRARY_PATH: vvDir },
    stdio: "ignore",
  });

  const outDir = path.join(__dirname, "results", "step-a-concurrent-voicevox");
  fs.mkdirSync(outDir, { recursive: true });

  const prompts = [
    [
      { role: "system", content: "You are a friendly cafe clerk in Tokyo. Respond in 1-2 natural Japanese sentences only." },
      { role: "user", content: "すみません、アイスコーヒーをひとつください。" },
    ],
    [
      { role: "system", content: "You are a polite hotel receptionist. Respond in 1-2 natural Japanese sentences only." },
      { role: "user", content: "ミンと申します。今日から二泊で予約しています。" },
    ],
    [
      { role: "system", content: "You are a coworker from Kyoto. Respond in 1-2 natural Japanese sentences only." },
      { role: "user", content: "あまり人が多くないおすすめの場所があったら教えてほしいです。" },
    ],
    [
      { role: "system", content: "You are a doctor at a clinic. Respond in 1-2 natural Japanese sentences only." },
      { role: "user", content: "昨日の夜からのどが痛くて、少し熱もあります。" },
    ],
    [
      { role: "system", content: "You are a friendly classmate. Respond in 1-2 natural Japanese sentences only." },
      { role: "user", content: "よく料理を作ったり、日本のアニメを見たりしています。" },
    ],
  ];

  try {
    const vvVersion = await waitForVoicevox();
    const warmupTts = await synthesizeVoicevox("いらっしゃいませ。ご注文はお決まりですか。");
    const vvRssKiB = Number(safeExec("ps", ["-o", "rss=", "-p", String(vvProc.pid)])) || 0;
    const vvRssMiB = Math.round(vvRssKiB / 1024);
    const baselineGpuWithVv = parseNvidiaSmiCsv(
      safeExec("nvidia-smi", ["--query-gpu=name,memory.total,memory.used,memory.free", "--format=csv,noheader"])
    );
    const baselineRamWithVv = getSystemRamMiB();
    console.log(
      `VOICEVOX ${vvVersion} ready (PID ${vvProc.pid}, RSS=${vvRssMiB} MiB, warmupTTS=${warmupTts.ms}ms, GPU VRAM=${baselineGpuWithVv?.memoryUsedMiB} MiB)`
    );

    const results = [];
    let prev = null;

    for (const model of models) {
      if (prev) await unloadModel(prev);
      prev = model;

      // Warm up LLM
      await streamV1Chat(model, [{ role: "user", content: "こんにちは" }]);
      const psInfo = parseOllamaPs(safeExec("ollama", ["ps"]), model);
      const gpu = parseNvidiaSmiCsv(
        safeExec("nvidia-smi", ["--query-gpu=name,memory.total,memory.used,memory.free", "--format=csv,noheader"])
      );
      const ram = getSystemRamMiB();

      const ttfts = [];
      const speeds = [];
      const ttsTimes = [];

      for (const msgs of prompts) {
        // Run LLM streaming AND VOICEVOX TTS synthesis simultaneously
        const [llmRes, ttsRes] = await Promise.all([
          streamV1Chat(model, msgs),
          synthesizeVoicevox("かしこまりました。少々お待ちくださいませ。"),
        ]);
        ttfts.push(llmRes.ttftMs);
        if (llmRes.tokensPerSec) speeds.push(llmRes.tokensPerSec);
        ttsTimes.push(ttsRes.ms);
      }

      const entry = {
        model,
        ollamaPsProcessor: psInfo?.processor ?? "n/a",
        vramUsedMiB: gpu?.memoryUsedMiB ?? null,
        vramTotalMiB: gpu?.memoryTotalMiB ?? null,
        ramUsedMiB: ram?.usedMiB ?? null,
        ramAvailableMiB: ram?.availableMiB ?? null,
        medianTtftMs: median(ttfts),
        medianTokPerSec: median(speeds),
        medianVoicevoxSynthMs: median(ttsTimes),
      };
      results.push(entry);
      console.log(`  ${model}:`, JSON.stringify(entry));
    }

    const report = {
      generatedAt: new Date().toISOString(),
      voicevox: { version: vvVersion, rssMiB: vvRssMiB, warmupSynthMs: warmupTts.ms },
      baselineGpuWithVv,
      baselineRamWithVv,
      results,
    };
    fs.writeFileSync(path.join(outDir, "concurrent-results.json"), JSON.stringify(report, null, 2));
    console.log(`\nSaved concurrent results to ${outDir}/concurrent-results.json`);
  } finally {
    try {
      vvProc.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((r) => setTimeout(r, 1000));
    try {
      if (vvProc.exitCode === null) vvProc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
