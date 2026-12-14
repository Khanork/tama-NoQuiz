import { describe, expect, it } from "vitest";
import {
  deriveOllamaTagsUrl,
  isOllamaModelInstalled,
  parseOllamaTagsPayload,
} from "@/lib/ollama-tags";

describe("ollama tags helpers", () => {
  it("derives /api/tags from OpenAI-compatible local base URLs", () => {
    expect(deriveOllamaTagsUrl("http://127.0.0.1:11434/v1")).toBe(
      "http://127.0.0.1:11434/api/tags"
    );
    expect(deriveOllamaTagsUrl("http://localhost:11434/v1/")).toBe(
      "http://localhost:11434/api/tags"
    );
    expect(deriveOllamaTagsUrl("http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/api/tags"
    );
    expect(deriveOllamaTagsUrl("http://127.0.0.1:8080/proxy/v1")).toBe(
      "http://127.0.0.1:8080/proxy/api/tags"
    );
    expect(deriveOllamaTagsUrl("not-a-url")).toBeNull();
  });

  it("parses Ollama /api/tags payload and rejects non-Ollama responses", () => {
    expect(
      parseOllamaTagsPayload({
        models: [
          { name: "gemma4:e2b", model: "gemma4:e2b" },
          { name: "llama3.2:latest" },
        ],
      })
    ).toEqual(["gemma4:e2b", "llama3.2:latest"]);

    expect(parseOllamaTagsPayload({ data: [{ id: "lmstudio-model" }] })).toBeNull();
    expect(parseOllamaTagsPayload(null)).toBeNull();
  });

  it("matches exact tags and implicit :latest without confusing e4b and e2b", () => {
    const installed = ["gemma4:e2b", "llama3.2:latest", "hf.co/org/model:Q4_K_M"];

    expect(isOllamaModelInstalled("gemma4:e2b", installed)).toBe(true);
    expect(isOllamaModelInstalled("llama3.2", installed)).toBe(true);
    expect(isOllamaModelInstalled("llama3.2:latest", installed)).toBe(true);
    expect(isOllamaModelInstalled("hf.co/org/model:Q4_K_M", installed)).toBe(true);

    // Crucial: saved gemma4:e4b must NOT match installed gemma4:e2b
    expect(isOllamaModelInstalled("gemma4:e4b", installed)).toBe(false);
    expect(isOllamaModelInstalled("qwen3.5:4b", installed)).toBe(false);
  });
});
