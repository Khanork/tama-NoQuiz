/**
 * Shared JSON extraction and loose parsing helpers for LLM responses.
 */

export function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "";
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    return fenced[1].trim();
  }

  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return trimmed.slice(start, end + 1);
  }

  return trimmed;
}

export function parseLooseJsonObject(text: string): Record<string, unknown> | null {
  const candidate = text.trim();
  if (!candidate) {
    return null;
  }

  const tryParse = (raw: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  return tryParse(candidate) ?? tryParse(candidate.replace(/,\s*([}\]])/g, "$1"));
}
