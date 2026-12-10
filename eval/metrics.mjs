/**
 * Automated scoring, JSON schema validation, and telemetry parsing helpers
 * for Tama's LLM evaluation suite. Pure ESM with zero external dependencies.
 */

const JAPANESE_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF]/;
const LATIN_WORD_RE = /[A-Za-z]{2,}/g;
const PARENTHETICAL_READING_RE =
  /[\p{Script=Han}々〆ヵヶ][\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}々〆ヵヶー]*\s*[（(][\p{Script=Hiragana}\p{Script=Katakana}ー・\s]+[）)]/u;
const THINK_LEAK_RE = /<\/?think\b|^\s*(?:Thinking Process|Reasoning):/i;
const CJK_WORD_SPACE_RE = /[\u3040-\u30FF\u4E00-\u9FFF][ \t]+[\u3040-\u30FF\u4E00-\u9FFF]/;
const VIETNAMESE_DIACRITIC_RE =
  /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/gi;

export function analyzeJapaneseReply(text) {
  const trimmed = (text ?? "").trim();
  const latinMatches = trimmed.match(LATIN_WORD_RE) ?? [];
  const hasJapanese = JAPANESE_CHAR_RE.test(trimmed);
  const hasRomajiOrEnglish = latinMatches.length > 0;
  const hasParentheticalReading = PARENTHETICAL_READING_RE.test(trimmed);
  const hasThinkLeak = THINK_LEAK_RE.test(trimmed);
  const hasWordSpaces = CJK_WORD_SPACE_RE.test(trimmed);
  const sentenceCount = trimmed
    ? trimmed.split(/[。！？!?]+/).filter((part) => part.trim().length > 0).length
    : 0;

  return {
    nonEmpty: trimmed.length > 0,
    charCount: trimmed.length,
    sentenceCount,
    hasJapanese,
    hasRomajiOrEnglish,
    latinTokens: latinMatches.slice(0, 10),
    hasParentheticalReading,
    hasThinkLeak,
    hasWordSpaces,
    isCleanJapanese:
      trimmed.length > 0 &&
      hasJapanese &&
      !hasRomajiOrEnglish &&
      !hasParentheticalReading &&
      !hasThinkLeak,
  };
}

export function analyzeVietnameseExplanation(text) {
  const trimmed = (text ?? "").trim();
  const viMatches = trimmed.match(VIETNAMESE_DIACRITIC_RE) ?? [];
  const hasJapaneseExample = JAPANESE_CHAR_RE.test(trimmed);
  const hasThinkLeak = THINK_LEAK_RE.test(trimmed);
  const hasVietnamese = viMatches.length >= 6;

  return {
    nonEmpty: trimmed.length > 0,
    charCount: trimmed.length,
    vietnameseDiacriticCount: viMatches.length,
    hasVietnamese,
    hasJapaneseExample,
    hasThinkLeak,
    passesBasicCheck: trimmed.length > 0 && hasVietnamese && hasJapaneseExample && !hasThinkLeak,
  };
}

/**
 * Attempt strict JSON.parse first, then optional markdown-fence extraction.
 */
export function parseJsonOutput(rawText) {
  const trimmed = (rawText ?? "").trim();
  if (!trimmed) {
    return { parsed: null, strictRawJson: false, usedFenceStrip: false, parseError: "Empty response" };
  }

  try {
    return {
      parsed: JSON.parse(trimmed),
      strictRawJson: true,
      usedFenceStrip: false,
      parseError: null,
    };
  } catch (strictErr) {
    const fenced = trimmed
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```\s*$/i, "")
      .trim();
    if (fenced !== trimmed) {
      try {
        return {
          parsed: JSON.parse(fenced),
          strictRawJson: false,
          usedFenceStrip: true,
          parseError: null,
        };
      } catch {
        // fall through
      }
    }
    return {
      parsed: null,
      strictRawJson: false,
      usedFenceStrip: false,
      parseError: strictErr instanceof Error ? strictErr.message : String(strictErr),
    };
  }
}

/**
 * Recursive JSON Schema validator supporting the subset used by Tama schemas:
 * type, properties, required, additionalProperties, items, minItems, maxItems, enum.
 */
export function validateAgainstSchema(value, schema, path = "$") {
  const errors = [];

  if (!schema || typeof schema !== "object") {
    return { valid: true, errors };
  }

  if (schema.type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object`);
      return { valid: false, errors };
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      const allowed = new Set(Object.keys(schema.properties));
      for (const key of Object.keys(value)) {
        if (!allowed.has(key)) {
          errors.push(`${path}.${key}: unexpected additional property`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in value) {
          const child = validateAgainstSchema(value[key], propSchema, `${path}.${key}`);
          errors.push(...child.errors);
        }
      }
    }
    return { valid: errors.length === 0, errors };
  }

  if (schema.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array`);
      return { valid: false, errors };
    }
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: expected at least ${schema.minItems} items, got ${value.length}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: expected at most ${schema.maxItems} items, got ${value.length}`);
    }
    if (schema.items) {
      value.forEach((item, index) => {
        const child = validateAgainstSchema(item, schema.items, `${path}[${index}]`);
        errors.push(...child.errors);
      });
    }
    return { valid: errors.length === 0, errors };
  }

  if (schema.type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}: expected string`);
      return { valid: false, errors };
    }
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
      errors.push(`${path}: "${value}" is not in enum [${schema.enum.join(", ")}]`);
    }
    return { valid: errors.length === 0, errors };
  }

  if (schema.type === "number" || schema.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`${path}: expected ${schema.type}`);
      return { valid: false, errors };
    }
    if (schema.type === "integer" && !Number.isInteger(value)) {
      errors.push(`${path}: expected integer`);
    }
    return { valid: errors.length === 0, errors };
  }

  if (schema.type === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`${path}: expected boolean`);
    }
    return { valid: errors.length === 0, errors };
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Additional semantic validation for Tama quiz JSON beyond pure schema structure.
 */
export function validateQuizSemantics(parsed) {
  const errors = [];
  const questions = parsed?.quiz?.questions;
  if (!Array.isArray(questions)) {
    return { valid: false, errors: ["quiz.questions is not an array"] };
  }

  questions.forEach((q, idx) => {
    if (!q?.prompt?.trim()) {
      errors.push(`questions[${idx}]: empty prompt`);
    }
    if (!q?.correctAnswer?.trim()) {
      errors.push(`questions[${idx}]: empty correctAnswer`);
    }
    if (q?.type === "multiple_choice" || q?.type === "dropdown") {
      if (!Array.isArray(q.options) || q.options.length < 2) {
        errors.push(`questions[${idx}]: ${q.type} needs >= 2 options`);
      } else if (!q.options.includes(q.correctAnswer)) {
        errors.push(`questions[${idx}]: correctAnswer "${q.correctAnswer}" not found in options`);
      }
    }
  });

  return { valid: errors.length === 0, errors };
}

export function checkGrammarGoldMatch(parsedFeedback, goldPatterns) {
  if (!Array.isArray(goldPatterns) || goldPatterns.length === 0) {
    return { matched: false, matchedPattern: null };
  }
  const points = Array.isArray(parsedFeedback?.grammar_points)
    ? parsedFeedback.grammar_points
    : [];
  const corpus = points
    .map((p) => `${p?.correction ?? ""} ${p?.explanation ?? ""}`)
    .join("\n");

  for (const pattern of goldPatterns) {
    if (corpus.includes(pattern)) {
      return { matched: true, matchedPattern: pattern };
    }
  }
  return { matched: false, matchedPattern: null };
}

export function parseOllamaShow(output) {
  const grab = (label) => {
    const match = output.match(new RegExp(`^\\s*${label}\\s+(.+?)\\s*$`, "mi"));
    return match ? match[1].trim() : null;
  };
  return {
    architecture: grab("architecture"),
    parameters: grab("parameters"),
    contextLength: grab("context length"),
    quantization: grab("quantization"),
  };
}

export function parseOllamaPs(output, modelTag) {
  const lines = (output ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;

  const targetLower = (modelTag ?? "").toLowerCase();
  const dataLines = lines.slice(1);
  const matchLine =
    dataLines.find((line) => line.toLowerCase().startsWith(targetLower)) ??
    dataLines.find((line) => {
      const name = line.split(/\s{2,}/)[0]?.toLowerCase() ?? "";
      return targetLower && (name.includes(targetLower) || targetLower.includes(name));
    }) ??
    dataLines[0];

  if (!matchLine) return null;

  const cols = matchLine.split(/\s{2,}/).map((c) => c.trim());
  const processor = cols[3] ?? "";
  return {
    name: cols[0] ?? "",
    id: cols[1] ?? "",
    size: cols[2] ?? "",
    processor,
    is100PercentGpu: /^100%\s*GPU$/i.test(processor),
    context: cols[4] ?? "",
    runner: cols[5] ?? "",
  };
}

export function parseNvidiaSmiCsv(output) {
  const firstLine = (output ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const parts = firstLine.split(",").map((p) => p.trim());
  const parseMiB = (raw) => {
    const match = (raw ?? "").match(/(\d+(?:\.\d+)?)/);
    return match ? Number(match[1]) : null;
  };
  return {
    gpuName: parts[0] ?? "",
    memoryTotalMiB: parseMiB(parts[1]),
    memoryUsedMiB: parseMiB(parts[2]),
    memoryFreeMiB: parseMiB(parts[3]),
  };
}

export function median(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 0 ? (nums[mid - 1] + nums[mid]) / 2 : nums[mid];
}
