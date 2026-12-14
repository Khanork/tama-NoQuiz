export function deriveOllamaTagsUrl(localBaseUrl: string): string | null {
  const trimmed = localBaseUrl.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const normalizedPath = parsed.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1(?:\/.*)?$/i, "")
    .replace(/\/api\/tags$/i, "");

  return `${parsed.origin}${normalizedPath}/api/tags`;
}

export function parseOllamaTagsPayload(payload: unknown): string[] | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }

  const models = (payload as Record<string, unknown>).models;
  if (!Array.isArray(models)) {
    return null;
  }

  const names = new Set<string>();
  for (const item of models) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const rawName =
      typeof record.name === "string"
        ? record.name
        : typeof record.model === "string"
          ? record.model
          : "";
    const trimmed = rawName.trim();
    if (trimmed) {
      names.add(trimmed);
    }
  }

  return Array.from(names);
}

function splitModelTag(model: string): { base: string; tag: string } {
  const normalized = model.trim().toLowerCase();
  const lastSlash = normalized.lastIndexOf("/");
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon > lastSlash) {
    return {
      base: normalized.slice(0, lastColon),
      tag: normalized.slice(lastColon + 1) || "latest",
    };
  }
  return { base: normalized, tag: "latest" };
}

export function isOllamaModelInstalled(
  savedModel: string,
  installedTags: readonly string[]
): boolean {
  const target = savedModel.trim();
  if (!target) return false;
  const targetParts = splitModelTag(target);

  return installedTags.some((installed) => {
    const trimmed = installed.trim();
    if (!trimmed) return false;
    if (trimmed.toLowerCase() === target.toLowerCase()) {
      return true;
    }
    const installedParts = splitModelTag(trimmed);
    return (
      installedParts.base === targetParts.base &&
      installedParts.tag === targetParts.tag
    );
  });
}

export async function fetchOllamaInstalledModels(
  localBaseUrl: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<string[] | null> {
  const tagsUrl = deriveOllamaTagsUrl(localBaseUrl);
  if (!tagsUrl) return null;

  const controller = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 2500;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = options?.signal;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      return null;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await fetch(tagsUrl, {
      method: "GET",
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    const json: unknown = await response.json();
    return parseOllamaTagsPayload(json);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
