import crypto from "node:crypto";

/**
 * Deterministic-or-random Fisher-Yates shuffle for anonymizing candidate order per case.
 */
function shuffle(items, seedStr) {
  const arr = [...items];
  let hash = crypto.createHash("sha256").update(seedStr).digest();
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const byte = hash[i % hash.length];
    const j = byte % (i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
    hash = crypto.createHash("sha256").update(hash).digest();
  }
  return arr;
}

/**
 * Build a blind Markdown scoring sheet (`blind-eval.md`) and a separate secret
 * mapping (`blind-key.json`) so the evaluator can rate conversation quality and
 * JLPT adherence (1-5) without knowing which model generated which reply.
 *
 * @param {object} params
 * @param {Array} params.cases - Full eval case list from cases.json
 * @param {Array} params.modelRuns - Array of `{ runId, label, model, api, resultsByCaseId }`
 * @param {string} [params.seed] - Seed for per-case shuffle
 */
export function buildBlindEvaluation({ cases, modelRuns, seed = "tama-step-a-v1" }) {
  const blindCases = cases.filter((c) => c.includeInBlind);
  const key = {
    version: 1,
    generatedAt: new Date().toISOString(),
    seed,
    models: modelRuns.map((m) => ({
      runId: m.runId,
      model: m.model,
      api: m.api,
      quantization: m.quantization ?? null,
    })),
    cases: {},
  };

  const md = [];
  md.push("# Phiếu chấm mù chất lượng hội thoại & bám JLPT (Bước A)");
  md.push("");
  md.push("Tên model đã được ẩn và xáo trộn ngẫu nhiên cho **từng case** (`A`, `B`, `C`, ...) để tránh thiên vị.");
  md.push("");
  md.push("## Thang chấm (1–5)");
  md.push("- **Hội thoại (1–5):** 1 = lạc đề/lỗi nặng/lọt tiếng Anh hoặc thinking; 3 = hiểu ý nhưng cứng hoặc hơi dài; 5 = tự nhiên như người bản xứ, đúng vai, độ dài hợp lý.");
  md.push("- **Bám JLPT (1–5):** 1 = sai trình độ rõ rệt (N5 dùng từ/ngữ pháp N2 hoặc ngược lại); 3 = chấp nhận được; 5 = từ vựng/ngữ pháp khớp đúng trình độ yêu cầu.");
  md.push("- Với phần **Phụ lục giải thích tiếng Việt** (5 case cuối): chấm **Tiếng Việt & chính xác (1–5)**.");
  md.push("");
  md.push("## Cách điền điểm");
  md.push("Điền số 1–5 vào đúng ô trong dòng `Score:` (giữ nguyên định dạng), sau đó chạy:");
  md.push("```bash");
  md.push("node eval/score-blind.mjs <đường-dẫn-blind-eval.md> <đường-dẫn-blind-key.json>");
  md.push("```");
  md.push("");

  const convCases = blindCases.filter((c) => c.category === "conversation");
  const viCases = blindCases.filter((c) => c.category === "vietnamese_explanation");

  md.push(`---`);
  md.push(`## Phần 1: Hội thoại theo tình huống (${convCases.length} case)`);
  md.push("");

  for (const evalCase of convCases) {
    const shuffled = shuffle(modelRuns, `${seed}:${evalCase.id}`);
    key.cases[evalCase.id] = {};

    md.push(`### ${evalCase.id} — [${evalCase.jlpt}] ${evalCase.scenarioTitle}`);
    md.push(`- **Bối cảnh:** ${evalCase.setting} | **Vai AI:** ${evalCase.characterRole}`);
    for (const msg of evalCase.messages) {
      md.push(`- **${msg.role === "user" ? "Người học" : "AI trước đó"}:** ${msg.content}`);
    }
    md.push("");

    shuffled.forEach((run, index) => {
      const slot = String.fromCharCode(65 + index); // A, B, C, ...
      key.cases[evalCase.id][slot] = {
        runId: run.runId,
        model: run.model,
        api: run.api,
      };

      const caseRuns = run.resultsByCaseId[evalCase.id] ?? [];
      md.push(`#### Ứng viên ${slot}`);
      if (caseRuns.length === 0) {
        md.push(`> *(Không có phản hồi)*`);
      } else {
        caseRuns.forEach((attempt, rIdx) => {
          const text = attempt.error
            ? `[ERROR: ${attempt.error}]`
            : (attempt.text || "(trống)").replace(/\r?\n/g, " ⏎ ");
          md.push(`- Lần ${rIdx + 1}: ${text}`);
        });
      }
      md.push(`- Score [${evalCase.id}:${slot}]: hoi_thoai= /5 | jlpt= /5`);
      md.push("");
    });
  }

  if (viCases.length > 0) {
    md.push(`---`);
    md.push(`## Phần 2 (Phụ lục): Giải thích ngữ pháp bằng tiếng Việt (${viCases.length} case)`);
    md.push("");

    for (const evalCase of viCases) {
      const shuffled = shuffle(modelRuns, `${seed}:${evalCase.id}`);
      key.cases[evalCase.id] = {};

      md.push(`### ${evalCase.id} — [${evalCase.jlpt}]`);
      md.push(`- **Câu hỏi:** ${evalCase.question}`);
      md.push("");

      shuffled.forEach((run, index) => {
        const slot = String.fromCharCode(65 + index);
        key.cases[evalCase.id][slot] = {
          runId: run.runId,
          model: run.model,
          api: run.api,
        };

        const caseRuns = run.resultsByCaseId[evalCase.id] ?? [];
        const attempt = caseRuns[0];
        const text = !attempt
          ? "(không có phản hồi)"
          : attempt.error
            ? `[ERROR: ${attempt.error}]`
            : attempt.text || "(trống)";

        md.push(`#### Ứng viên ${slot}`);
        md.push("```text");
        md.push(text.trim());
        md.push("```");
        md.push(`- Score [${evalCase.id}:${slot}]: vi_chinh_xac= /5`);
        md.push("");
      });
    }
  }

  return { markdown: md.join("\n"), key };
}

/**
 * Parse completed scores from `blind-eval.md` and aggregate averages per real model.
 */
export function aggregateBlindScores(markdownText, blindKey) {
  const byRunId = new Map();
  for (const m of blindKey.models) {
    byRunId.set(m.runId, {
      runId: m.runId,
      model: m.model,
      api: m.api,
      hoiThoai: [],
      jlpt: [],
      viChinhXac: [],
    });
  }

  const convRegex =
    /Score\s+\[([^:\]]+):([A-Z])\]:\s*hoi_thoai=\s*(\d(?:\.\d)?)\s*\/5\s*\|\s*jlpt=\s*(\d(?:\.\d)?)\s*\/5/gi;
  let match;
  while ((match = convRegex.exec(markdownText)) !== null) {
    const [, caseId, slot, htRaw, jlptRaw] = match;
    const mapping = blindKey.cases?.[caseId]?.[slot];
    if (!mapping) continue;
    const bucket = byRunId.get(mapping.runId);
    if (!bucket) continue;
    bucket.hoiThoai.push(Number(htRaw));
    bucket.jlpt.push(Number(jlptRaw));
  }

  const viRegex = /Score\s+\[([^:\]]+):([A-Z])\]:\s*vi_chinh_xac=\s*(\d(?:\.\d)?)\s*\/5/gi;
  while ((match = viRegex.exec(markdownText)) !== null) {
    const [, caseId, slot, viRaw] = match;
    const mapping = blindKey.cases?.[caseId]?.[slot];
    if (!mapping) continue;
    const bucket = byRunId.get(mapping.runId);
    if (!bucket) continue;
    bucket.viChinhXac.push(Number(viRaw));
  }

  const avg = (arr) =>
    arr.length === 0 ? null : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100;

  return Array.from(byRunId.values()).map((entry) => ({
    runId: entry.runId,
    model: entry.model,
    api: entry.api,
    convScoredCount: entry.hoiThoai.length,
    avgHoiThoai: avg(entry.hoiThoai),
    avgJlpt: avg(entry.jlpt),
    viScoredCount: entry.viChinhXac.length,
    avgViChinhXac: avg(entry.viChinhXac),
  }));
}
