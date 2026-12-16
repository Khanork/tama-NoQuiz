import type {
  AppLocale,
  FeedbackLanguage,
  LLMTask,
  Message,
  OngoingChat,
  ResponseLength,
  Scenario,
  ShadowTurn,
  StudyPlanSourceSignals,
  StudyPlanTaskKind,
  StudyPlanTaskTarget,
  TaskModelOverride,
  TaskModelRouting,
  UserProfile,
  VocabItem,
} from "@/types";
import {
  CONVERSATION_TOOLS,
  type ToolDefinition,
  executeTool,
  trackVocabularyUsage,
  type ToolCall,
  type ToolResult,
} from "@/services/tools";
import { formatLocalDate } from "@/services/local-date";
import { extractJsonObject as extractRawJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import { SentenceStreamSplitter } from "@/lib/sentence-stream";
import { consumeSSEStream, isAbortError } from "@/services/sse-parser";
import { deleteSecret, getCachedSecret, saveSecret } from "@/services/secrets";
import { getFeedbackLanguage, resolveFeedbackLanguage } from "@/services/app-config";
import { isTauriRuntime, japaneseToHiragana } from "@/services/japanese";

export { isAbortError };
import {
  getLowestSupportedReasoningEffort,
  getOpenRouterModelCapabilities,
  getReasoningPreference,
  isAutomaticModelRecoveryEnabled,
  supportsOpenRouterParameter,
  type ManualReasoningEffort,
  type OpenRouterModelCapabilities,
} from "@/services/model-compatibility";

// ── Provider Config ──────────────────────────────────────────────

export type LLMProvider = "anthropic" | "openrouter" | "local";

export interface GeneratedCustomScenarioDetails {
  title_ja: string;
  setting: string;
  character_role: string;
  objectives: string[];
  custom_prompt?: string;
}

export interface GeneratedShadowScript {
  turns: ShadowTurn[];
  focusPhrases: string[];
}

export interface GeneratedStudyPlanCopyRequest {
  locale: AppLocale;
  focusSummary: string;
  reasoningSummary: string;
  tasks: Array<{
    id: string;
    kind: StudyPlanTaskKind;
    title: string;
    description: string;
    ctaLabel: string;
    target: StudyPlanTaskTarget;
  }>;
  sourceSignals: StudyPlanSourceSignals;
}

export interface GeneratedStudyPlanCopy {
  focusSummary: string;
  reasoningSummary: string;
  tasks: Array<{
    id: string;
    title: string;
    description: string;
    ctaLabel: string;
  }>;
}

const STORAGE_KEYS = {
  LLM_PROVIDER: "tama_llm_provider",
  OPENROUTER_MODEL: "tama_openrouter_model",
  LOCAL_BASE_URL: "tama_local_llm_base_url",
  LOCAL_MODEL: "tama_local_llm_model",
  LOCAL_TOOLS_ENABLED: "tama_local_tools_enabled",
  TASK_MODEL_ROUTING: "tama_task_model_routing",
} as const;

export const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";
export const DEFAULT_OPENROUTER_MODEL = "anthropic/claude-sonnet-4-6";
export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:11434/v1";
export const DEFAULT_LOCAL_MODEL = "gemma4:e2b";
const MAX_TOOL_ROUNDS = 3;
const MAX_INVALID_JSON_RETRIES = 1;
const MAX_AUTOMATIC_RECOVERY_RETRIES = 1;

export const NON_STREAMING_TIMEOUT_MS = 60_000;
export const STREAMING_TIMEOUT_MS = 120_000;
export const LOCAL_MODELS_TIMEOUT_MS = 10_000;

function createTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; didTimeout: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

function buildTimeoutFailureMessage(provider: ProviderLabel, timeoutMs: number): string {
  return `${provider} API request timed out after ${Math.round(timeoutMs / 1000)}s`;
}

export const TASK_TEMPERATURES = {
  conversation: 0.7,
  structured: 0,
  translation: 0.2,
  summary: 0.2,
} as const;

export type RequestKind = keyof typeof TASK_TEMPERATURES;

function emitConfigChanged(): void {
  window.dispatchEvent(new Event("tama-config-changed"));
}

// Anthropic key (persisted in OS Keychain, cached in memory)
export function getApiKey(): string | null {
  return getCachedSecret("anthropic_api_key");
}
export async function setApiKey(key: string): Promise<void> {
  await saveSecret("anthropic_api_key", key);
  emitConfigChanged();
}
export async function clearApiKey(): Promise<void> {
  await deleteSecret("anthropic_api_key");
  emitConfigChanged();
}

// LLM provider
export function getLLMProvider(): LLMProvider {
  return (localStorage.getItem(STORAGE_KEYS.LLM_PROVIDER) as LLMProvider) || "anthropic";
}
export function setLLMProvider(provider: LLMProvider): void {
  localStorage.setItem(STORAGE_KEYS.LLM_PROVIDER, provider);
  emitConfigChanged();
}

// OpenRouter
export function getOpenRouterApiKey(): string | null {
  return getCachedSecret("openrouter_api_key");
}
export async function setOpenRouterApiKey(key: string): Promise<void> {
  await saveSecret("openrouter_api_key", key);
  emitConfigChanged();
}
export async function clearOpenRouterApiKey(): Promise<void> {
  await deleteSecret("openrouter_api_key");
  localStorage.removeItem(STORAGE_KEYS.OPENROUTER_MODEL);
  emitConfigChanged();
}
export function getOpenRouterModel(): string {
  return localStorage.getItem(STORAGE_KEYS.OPENROUTER_MODEL) || DEFAULT_OPENROUTER_MODEL;
}
export function setOpenRouterModel(model: string): void {
  localStorage.setItem(STORAGE_KEYS.OPENROUTER_MODEL, model);
  emitConfigChanged();
}

// Local OpenAI-compatible server (Ollama, LM Studio, llama.cpp, etc.)
export function getLocalBaseUrl(): string {
  return localStorage.getItem(STORAGE_KEYS.LOCAL_BASE_URL) || DEFAULT_LOCAL_BASE_URL;
}
export function setLocalBaseUrl(url: string): void {
  localStorage.setItem(STORAGE_KEYS.LOCAL_BASE_URL, url.trim().replace(/\/+$/, ""));
  emitConfigChanged();
}
export function getLocalModel(): string {
  return localStorage.getItem(STORAGE_KEYS.LOCAL_MODEL) || DEFAULT_LOCAL_MODEL;
}
export function setLocalModel(model: string): void {
  localStorage.setItem(STORAGE_KEYS.LOCAL_MODEL, model.trim());
  emitConfigChanged();
}
export function getLocalApiKey(): string | null {
  return getCachedSecret("local_llm_api_key");
}
export async function setLocalApiKey(key: string): Promise<void> {
  await saveSecret("local_llm_api_key", key);
  emitConfigChanged();
}
export function isLocalToolsEnabled(): boolean {
  return localStorage.getItem(STORAGE_KEYS.LOCAL_TOOLS_ENABLED) === "true";
}
export function setLocalToolsEnabled(enabled: boolean): void {
  localStorage.setItem(STORAGE_KEYS.LOCAL_TOOLS_ENABLED, String(enabled));
  emitConfigChanged();
}
export async function clearLocalConfig(): Promise<void> {
  localStorage.removeItem(STORAGE_KEYS.LOCAL_BASE_URL);
  localStorage.removeItem(STORAGE_KEYS.LOCAL_MODEL);
  localStorage.removeItem(STORAGE_KEYS.LOCAL_TOOLS_ENABLED);
  await deleteSecret("local_llm_api_key");
  emitConfigChanged();
}
export function shouldUseToolCalling(provider: LLMProvider = getLLMProvider()): boolean {
  return provider !== "local" || isLocalToolsEnabled();
}

const VALID_LLM_PROVIDERS: ReadonlySet<string> = new Set(["anthropic", "openrouter", "local"]);
const VALID_LLM_TASKS: readonly LLMTask[] = ["chat", "feedback", "sensei"];

export function isProviderConfigured(provider: LLMProvider): boolean {
  if (provider === "openrouter") return Boolean(getOpenRouterApiKey()?.trim());
  if (provider === "local") return Boolean(getLocalBaseUrl() && getLocalModel());
  return Boolean(getApiKey()?.trim());
}

export function getTaskModelRouting(): TaskModelRouting {
  const raw = localStorage.getItem(STORAGE_KEYS.TASK_MODEL_ROUTING);
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    const sanitized: TaskModelRouting = {};

    for (const task of VALID_LLM_TASKS) {
      const entry = record[task];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const entryRec = entry as Record<string, unknown>;
      if (typeof entryRec.provider !== "string" || !VALID_LLM_PROVIDERS.has(entryRec.provider)) {
        continue;
      }
      const model =
        typeof entryRec.model === "string" && entryRec.model.trim()
          ? entryRec.model.trim()
          : undefined;
      sanitized[task] = model
        ? { provider: entryRec.provider as LLMProvider, model }
        : { provider: entryRec.provider as LLMProvider };
    }

    return sanitized;
  } catch {
    return {};
  }
}

export function setTaskModelRouting(routing: TaskModelRouting): void {
  const sanitized: TaskModelRouting = {};
  for (const task of VALID_LLM_TASKS) {
    const entry = routing[task];
    if (!entry || !VALID_LLM_PROVIDERS.has(entry.provider)) continue;
    const model = entry.model?.trim();
    sanitized[task] = model ? { provider: entry.provider, model } : { provider: entry.provider };
  }

  if (Object.keys(sanitized).length === 0) {
    localStorage.removeItem(STORAGE_KEYS.TASK_MODEL_ROUTING);
  } else {
    localStorage.setItem(STORAGE_KEYS.TASK_MODEL_ROUTING, JSON.stringify(sanitized));
  }
  emitConfigChanged();
}

export function setTaskModelOverride(task: LLMTask, override: TaskModelOverride | null): void {
  const current = getTaskModelRouting();
  if (!override) {
    delete current[task];
  } else {
    current[task] = override;
  }
  setTaskModelRouting(current);
}

export function clearTaskModelRouting(): void {
  localStorage.removeItem(STORAGE_KEYS.TASK_MODEL_ROUTING);
  emitConfigChanged();
}

export interface ResolvedTaskTarget {
  provider: LLMProvider;
  model: string;
}

export function resolveTaskTarget(task: LLMTask): ResolvedTaskTarget {
  const override = getTaskModelRouting()[task];
  const provider = override?.provider ?? getLLMProvider();
  const explicitModel = override?.model?.trim();

  if (provider === "anthropic") {
    return { provider, model: explicitModel || DEFAULT_ANTHROPIC_MODEL };
  }
  if (provider === "openrouter") {
    return { provider, model: explicitModel || getOpenRouterModel() };
  }
  return { provider, model: explicitModel || getLocalModel() };
}

/**
 * Check if the active LLM provider has an API key configured.
 */
export function hasApiKey(): boolean {
  return isProviderConfigured(getLLMProvider());
}

// ── Error ────────────────────────────────────────────────────────

export class ClaudeError extends Error {
  statusCode?: number;
  constructor(message: string, statusCode?: number) {
    super(message);
    this.name = "ClaudeError";
    this.statusCode = statusCode;
  }
}

function extractApiErrorMessage(errorText: string): string | null {
  const trimmed = errorText.trim();
  if (!trimmed) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return parsed.error.trim();
    }
    if (parsed.error && typeof parsed.error === "object") {
      const nested = parsed.error as Record<string, unknown>;
      if (typeof nested.message === "string" && nested.message.trim()) {
        return nested.message.trim();
      }
      if (typeof nested.type === "string" && nested.type.trim()) {
        return nested.type.trim();
      }
    }
  } catch {
    // Not JSON; fall through to plain text handling.
  }

  return trimmed.length > 240 ? `${trimmed.slice(0, 240)}...` : trimmed;
}

type ProviderLabel = "Anthropic" | "OpenRouter" | "Local model";

function buildApiFailureMessage(provider: ProviderLabel, response: Response, errorText: string): string {
  const statusLabel = response.statusText
    ? `${response.status} ${response.statusText}`
    : `${response.status}`;
  const apiDetail = extractApiErrorMessage(errorText);
  return apiDetail
    ? `${provider} API request failed (HTTP ${statusLabel}): ${apiDetail}`
    : `${provider} API request failed (HTTP ${statusLabel})`;
}

function buildNetworkFailureMessage(provider: ProviderLabel, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `${provider} API network request failed: ${detail}`;
}

function buildInvalidJsonMessage(provider: ProviderLabel, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return `${provider} returned an invalid JSON response: ${detail}`;
}

function extractJsonObject(text: string): string {
  const extracted = extractRawJsonObject(text);
  if (!extracted) throw new ClaudeError("No JSON returned by the AI");
  return extracted;
}

function parseOpenRouterToolArguments(
  argumentsText: string | undefined,
  toolName: string
): Record<string, unknown> {
  const raw = argumentsText?.trim();
  if (!raw) {
    return {};
  }

  try {
    return JSON.parse(extractJsonObject(raw)) as Record<string, unknown>;
  } catch (err) {
    throw new ClaudeError(
      `OpenRouter returned an invalid tool call for "${toolName}": ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

// ── Anthropic Types & Helpers ────────────────────────────────────

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | ToolResult;

interface AnthropicApiMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

interface AnthropicResponse {
  id: string;
  type: "message";
  role: "assistant";
  content: ContentBlock[];
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number };
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text)
    .join("");
}

function extractToolCalls(content: ContentBlock[]): ToolCall[] {
  return content
    .filter(
      (b): b is { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } =>
        b.type === "tool_use"
    )
    .map((b) => ({ id: b.id, name: b.name, input: b.input }));
}

// ── OpenRouter Types & Helpers ───────────────────────────────────

interface OpenRouterMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenRouterToolCall[];
  tool_call_id?: string;
}

interface OpenRouterToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface OpenRouterResponse {
  id?: string;
  model?: string;
  choices: Array<{
    message: {
      role: "assistant";
      content: string | null;
      tool_calls?: OpenRouterToolCall[];
      reasoning?: string | null;
      reasoning_content?: string | null;
      reasoning_details?: unknown[];
    };
    finish_reason: string | null;
  }>;
  usage?: {
    completion_tokens?: number;
    reasoning_tokens?: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
}

export interface JsonSchemaRequest {
  name: string;
  schema: Record<string, unknown>;
}

export interface OpenAICompatibleRequestOptions {
  tools?: ToolDefinition[];
  maxTokens?: number;
  responseSchema?: JsonSchemaRequest;
  requestKind?: RequestKind;
  temperature?: number;
  signal?: AbortSignal;
}

export interface StreamMessageOptions {
  task?: LLMTask;
  maxTokens?: number;
  temperature?: number;
  requestKind?: RequestKind;
  signal?: AbortSignal;
  onDelta?: (delta: string, accumulated: string) => void;
  onSentence?: (sentence: string) => void;
}

interface CompletionMetadata {
  provider: ProviderLabel;
  requestedModel: string;
  responseModel?: string;
  responseId?: string;
  finishReason?: string;
  completionTokens?: number;
  reasoningTokens?: number;
  reasoningPresent: boolean;
  recoveryAttempted: boolean;
  compatibilityFallbackUsed: boolean;
}

interface OpenAICompatibleResult {
  text: string;
  toolCalls: ToolCall[];
  isToolUse: boolean;
  rawMessage: OpenRouterMessage;
  metadata: CompletionMetadata;
}

function anthropicToolsToOpenRouter(tools: ToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

// ── Core API Calls ───────────────────────────────────────────────

async function callAnthropic(
  systemPrompt: string,
  messages: AnthropicApiMessage[],
  options?: {
    tools?: ToolDefinition[];
    maxTokens?: number;
    temperature?: number;
    model?: string;
    signal?: AbortSignal;
  }
): Promise<{ text: string; toolCalls: ToolCall[]; isToolUse: boolean; rawContent: ContentBlock[] }> {
  const apiKey = getApiKey();
  if (!apiKey) throw new ClaudeError("Anthropic API key not set");

  for (let attempt = 0; attempt <= MAX_INVALID_JSON_RETRIES; attempt += 1) {
    const body: Record<string, unknown> = {
      model: options?.model?.trim() || DEFAULT_ANTHROPIC_MODEL,
      max_tokens: options?.maxTokens ?? 1024,
      system: systemPrompt,
      messages,
    };
    if (options?.temperature !== undefined) body.temperature = options.temperature;
    if (options?.tools) body.tools = options.tools;

    let response: Response;
    let responseText: string;
    const timeout = createTimeoutSignal(NON_STREAMING_TIMEOUT_MS, options?.signal);
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify(body),
        signal: timeout.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error("Anthropic API error:", response.status);
        throw new ClaudeError(buildApiFailureMessage("Anthropic", response, errorText), response.status);
      }

      responseText = await response.text();
    } catch (err) {
      if (err instanceof ClaudeError) throw err;
      if (timeout.didTimeout() && !options?.signal?.aborted) {
        throw new ClaudeError(buildTimeoutFailureMessage("Anthropic", NON_STREAMING_TIMEOUT_MS));
      }
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      throw new ClaudeError(buildNetworkFailureMessage("Anthropic", err));
    } finally {
      timeout.cleanup();
    }

    let data: AnthropicResponse;
    try {
      data = JSON.parse(responseText) as AnthropicResponse;
    } catch (err) {
      console.error("Anthropic API invalid JSON", {
        status: response.status,
        length: responseText.length,
      });
      if (attempt < MAX_INVALID_JSON_RETRIES) {
        continue;
      }
      throw new ClaudeError(buildInvalidJsonMessage("Anthropic", err));
    }

    return {
      text: extractText(data.content),
      toolCalls: extractToolCalls(data.content),
      isToolUse: data.stop_reason === "tool_use",
      rawContent: data.content,
    };
  }

  throw new ClaudeError("Anthropic returned an invalid JSON response");
}

async function streamAnthropic(
  systemPrompt: string,
  messages: AnthropicApiMessage[],
  options: {
    tools?: ToolDefinition[];
    maxTokens?: number;
    temperature?: number;
    model?: string;
    signal?: AbortSignal;
  },
  onTextDelta: (delta: string) => void
): Promise<{ text: string; toolCalls: ToolCall[]; isToolUse: boolean; rawContent: ContentBlock[] }> {
  const apiKey = getApiKey();
  if (!apiKey) throw new ClaudeError("Anthropic API key not set");

  const body: Record<string, unknown> = {
    model: options.model?.trim() || DEFAULT_ANTHROPIC_MODEL,
    max_tokens: options.maxTokens ?? 1024,
    system: systemPrompt,
    messages,
    stream: true,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.tools) body.tools = options.tools;

  const timeout = createTimeoutSignal(STREAMING_TIMEOUT_MS, options.signal);
  try {
    let response: Response;
    try {
      response = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify(body),
        signal: timeout.signal,
      });
    } catch (err) {
      if (timeout.didTimeout() && !options.signal?.aborted) {
        throw new ClaudeError(buildTimeoutFailureMessage("Anthropic", STREAMING_TIMEOUT_MS));
      }
      if (isAbortError(err) || options.signal?.aborted) throw err;
      throw new ClaudeError(buildNetworkFailureMessage("Anthropic", err));
    }

    if (!response.ok) {
      const errorText = await response.text();
      console.error("Anthropic API error:", response.status);
      throw new ClaudeError(buildApiFailureMessage("Anthropic", response, errorText), response.status);
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!response.body || contentType.includes("application/json")) {
      const data = JSON.parse(await response.text()) as AnthropicResponse;
      const text = extractText(data.content);
      if (text) onTextDelta(text);
      return {
        text,
        toolCalls: extractToolCalls(data.content),
        isToolUse: data.stop_reason === "tool_use",
        rawContent: data.content,
      };
    }

    let accumulatedText = "";
    let stopReason = "";
    const blocks = new Map<
      number,
      | { type: "text"; text: string }
      | { type: "tool_use"; id: string; name: string; inputJson: string }
    >();

    try {
      await consumeSSEStream(
        response.body,
        (ev) => {
          if (!ev.data || ev.data === "[DONE]") return;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }

          const eventType = (typeof parsed.type === "string" ? parsed.type : ev.event) ?? "";
          if (eventType === "content_block_start") {
            const index = typeof parsed.index === "number" ? parsed.index : 0;
            const block = parsed.content_block as Record<string, unknown> | undefined;
            if (block?.type === "text") {
              const initialText = typeof block.text === "string" ? block.text : "";
              blocks.set(index, { type: "text", text: initialText });
              if (initialText) {
                accumulatedText += initialText;
                onTextDelta(initialText);
              }
            } else if (block?.type === "tool_use") {
              blocks.set(index, {
                type: "tool_use",
                id: typeof block.id === "string" ? block.id : `tool_${index}`,
                name: typeof block.name === "string" ? block.name : "",
                inputJson: "",
              });
            }
          } else if (eventType === "content_block_delta") {
            const index = typeof parsed.index === "number" ? parsed.index : 0;
            const delta = parsed.delta as Record<string, unknown> | undefined;
            const block = blocks.get(index);
            if (delta?.type === "text_delta" && typeof delta.text === "string") {
              if (block?.type === "text") {
                block.text += delta.text;
              }
              accumulatedText += delta.text;
              onTextDelta(delta.text);
            } else if (
              delta?.type === "input_json_delta" &&
              typeof delta.partial_json === "string" &&
              block?.type === "tool_use"
            ) {
              block.inputJson += delta.partial_json;
            }
          } else if (eventType === "message_delta") {
            const delta = parsed.delta as Record<string, unknown> | undefined;
            if (typeof delta?.stop_reason === "string") {
              stopReason = delta.stop_reason;
            }
          } else if (eventType === "error") {
            const errObj = parsed.error as Record<string, unknown> | undefined;
            const msg =
              typeof errObj?.message === "string"
                ? errObj.message
                : "Anthropic streaming error";
            throw new ClaudeError(msg);
          }
        },
        timeout.signal
      );
    } catch (err) {
      if (timeout.didTimeout() && !options.signal?.aborted) {
        throw new ClaudeError(buildTimeoutFailureMessage("Anthropic", STREAMING_TIMEOUT_MS));
      }
      throw err;
    }

    const rawContent: ContentBlock[] = [];
    const toolCalls: ToolCall[] = [];
    const sortedIndices = Array.from(blocks.keys()).sort((a, b) => a - b);
    for (const idx of sortedIndices) {
      const b = blocks.get(idx);
      if (!b) continue;
      if (b.type === "text") {
        rawContent.push({ type: "text", text: b.text });
      } else {
        const input = parseOpenRouterToolArguments(b.inputJson, b.name);
        rawContent.push({ type: "tool_use", id: b.id, name: b.name, input });
        toolCalls.push({ id: b.id, name: b.name, input });
      }
    }

    return {
      text: accumulatedText,
      toolCalls,
      isToolUse: stopReason === "tool_use" || toolCalls.length > 0,
      rawContent,
    };
  } finally {
    timeout.cleanup();
  }
}

interface OpenAICompatibleConfig {
  label: ProviderLabel;
  url: string;
  model: string;
  apiKey: string | null;
  capabilities?: OpenRouterModelCapabilities;
}

type RecoveryMode = "none" | "empty-output" | "parameter-fallback" | "invalid-json";

function getLocalChatCompletionsUrl(): string {
  const baseUrl = getLocalBaseUrl().trim().replace(/\/+$/, "");
  return baseUrl.endsWith("/chat/completions")
    ? baseUrl
    : `${baseUrl}/chat/completions`;
}

function getLocalModelsUrl(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  return normalized.endsWith("/chat/completions")
    ? `${normalized.slice(0, -"/chat/completions".length)}/models`
    : `${normalized}/models`;
}

export async function listLocalModels(
  baseUrl: string = getLocalBaseUrl(),
  apiKey: string | null = getLocalApiKey(),
  signal?: AbortSignal
): Promise<string[]> {
  const url = getLocalModelsUrl(baseUrl);
  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Only HTTP and HTTPS endpoints are supported");
    }
  } catch (err) {
    throw new ClaudeError(
      `Local model endpoint is invalid: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const headers: Record<string, string> = {};
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

  const timeout = createTimeoutSignal(LOCAL_MODELS_TIMEOUT_MS, signal);
  let responseText: string;
  try {
    const response = await fetch(url, { method: "GET", headers, signal: timeout.signal });
    if (!response.ok) {
      const errorText = await response.text();
      throw new ClaudeError(
        buildApiFailureMessage("Local model", response, errorText),
        response.status
      );
    }
    responseText = await response.text();
  } catch (err) {
    if (err instanceof ClaudeError) throw err;
    if (timeout.didTimeout() && !signal?.aborted) {
      throw new ClaudeError(buildTimeoutFailureMessage("Local model", LOCAL_MODELS_TIMEOUT_MS));
    }
    if (isAbortError(err) || signal?.aborted) throw err;
    throw new ClaudeError(buildNetworkFailureMessage("Local model", err));
  } finally {
    timeout.cleanup();
  }
  let data: unknown;
  try {
    data = JSON.parse(responseText) as unknown;
  } catch (err) {
    throw new ClaudeError(buildInvalidJsonMessage("Local model", err));
  }

  if (!data || typeof data !== "object" || !Array.isArray((data as { data?: unknown }).data)) {
    throw new ClaudeError("Local model server returned an invalid model list");
  }

  return (data as { data: Array<{ id?: unknown }> }).data
    .map((model) => model.id)
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
}

async function callOpenAICompatible(
  config: OpenAICompatibleConfig,
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options?: OpenAICompatibleRequestOptions
): Promise<OpenAICompatibleResult> {
  try {
    const parsedUrl = new URL(config.url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Only HTTP and HTTPS endpoints are supported");
    }
  } catch (err) {
    throw new ClaudeError(
      `${config.label} endpoint is invalid: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const automaticRecoveryEnabled = isAutomaticModelRecoveryEnabled();
  const maxAttempts = automaticRecoveryEnabled ? MAX_AUTOMATIC_RECOVERY_RETRIES + 1 : 1;
  const allMessages: OpenRouterMessage[] = [
    { role: "system", content: systemPrompt },
    ...messages,
  ];
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  let recoveryMode: RecoveryMode = "none";
  let observedReasoning = false;
  let observedReasoningTokens: number | undefined;
  let observedFinishReason: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const body = buildOpenAICompatibleRequestBody(config, allMessages, options, recoveryMode);

    let response: Response;
    let responseText: string;
    const timeout = createTimeoutSignal(NON_STREAMING_TIMEOUT_MS, options?.signal);
    try {
      response = await fetch(config.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: timeout.signal,
      });

      if (!response.ok) {
        const errorText = await response.text();
        const canRetryWithoutOptionalParameters =
          attempt + 1 < maxAttempts &&
          (response.status === 400 || response.status === 422) &&
          (Boolean(body.reasoning) ||
            body.reasoning_effort !== undefined ||
            body.temperature !== undefined ||
            Boolean(body.response_format) ||
            Boolean(body.tools));

        if (canRetryWithoutOptionalParameters) {
          recoveryMode = "parameter-fallback";
          continue;
        }

        console.error(`${config.label} API error:`, response.status);
        throw new ClaudeError(buildApiFailureMessage(config.label, response, errorText), response.status);
      }

      responseText = await response.text();
    } catch (err) {
      if (err instanceof ClaudeError) throw err;
      if (timeout.didTimeout() && !options?.signal?.aborted) {
        throw new ClaudeError(buildTimeoutFailureMessage(config.label, NON_STREAMING_TIMEOUT_MS));
      }
      if (isAbortError(err) || options?.signal?.aborted) throw err;
      throw new ClaudeError(buildNetworkFailureMessage(config.label, err));
    } finally {
      timeout.cleanup();
    }
    let data: OpenRouterResponse;
    try {
      data = JSON.parse(responseText) as OpenRouterResponse;
    } catch (err) {
      console.error(`${config.label} API returned invalid JSON:`, err);
      if (attempt + 1 < maxAttempts) {
        recoveryMode = "invalid-json";
        continue;
      }
      throw new ClaudeError(buildInvalidJsonMessage(config.label, err));
    }

    const choice = data.choices[0];
    if (!choice?.message) {
      if (attempt + 1 < maxAttempts) {
        recoveryMode = "empty-output";
        continue;
      }
      throw new ClaudeError(`${config.label} returned a response without a message`);
    }
    const toolCalls = (choice.message.tool_calls ?? []).map((tc) => ({
      id: tc.id,
      name: tc.function.name,
      input: parseOpenRouterToolArguments(tc.function.arguments, tc.function.name),
    }));

    const reasoningTokens =
      data.usage?.completion_tokens_details?.reasoning_tokens ?? data.usage?.reasoning_tokens;
    const reasoningPresent = Boolean(
      choice.message.reasoning?.trim() ||
      choice.message.reasoning_content?.trim() ||
      (choice.message.reasoning_details && choice.message.reasoning_details.length > 0) ||
      (reasoningTokens !== undefined && reasoningTokens > 0)
    );
    const finishReason = choice.finish_reason ?? undefined;
    observedReasoning ||= reasoningPresent;
    observedReasoningTokens = reasoningTokens ?? observedReasoningTokens;
    observedFinishReason = finishReason ?? observedFinishReason;

    const text = choice.message.content?.trim() ?? "";
    if (!text && toolCalls.length === 0 && attempt + 1 < maxAttempts) {
      recoveryMode = "empty-output";
      continue;
    }

    return {
      text,
      toolCalls,
      isToolUse: choice.finish_reason === "tool_calls" || toolCalls.length > 0,
      rawMessage: {
        role: "assistant",
        content: choice.message.content,
        tool_calls: choice.message.tool_calls,
      },
      metadata: {
        provider: config.label,
        requestedModel: config.model,
        responseModel: data.model,
        responseId: data.id,
        finishReason: finishReason ?? observedFinishReason,
        completionTokens: data.usage?.completion_tokens,
        reasoningTokens: reasoningTokens ?? observedReasoningTokens,
        reasoningPresent: reasoningPresent || observedReasoning,
        recoveryAttempted: attempt > 0,
        compatibilityFallbackUsed: recoveryMode === "parameter-fallback",
      },
    };
  }

  throw new ClaudeError(`${config.label} returned an invalid JSON response`);
}

async function streamOpenAICompatible(
  config: OpenAICompatibleConfig,
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options: OpenAICompatibleRequestOptions | undefined,
  onTextDelta: (delta: string) => void
): Promise<OpenAICompatibleResult> {
  try {
    const parsedUrl = new URL(config.url);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("Only HTTP and HTTPS endpoints are supported");
    }
  } catch (err) {
    throw new ClaudeError(
      `${config.label} endpoint is invalid: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const automaticRecoveryEnabled = isAutomaticModelRecoveryEnabled();
  const maxAttempts = automaticRecoveryEnabled ? MAX_AUTOMATIC_RECOVERY_RETRIES + 1 : 1;
  const allMessages: OpenRouterMessage[] = [
    { role: "system", content: systemPrompt },
    ...messages,
  ];
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

  let recoveryMode: RecoveryMode = "none";

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const body: Record<string, unknown> = {
      ...buildOpenAICompatibleRequestBody(config, allMessages, options, recoveryMode),
      stream: true,
    };

    const timeout = createTimeoutSignal(STREAMING_TIMEOUT_MS, options?.signal);
    let response: Response;
    try {
      try {
        response = await fetch(config.url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: timeout.signal,
        });
      } catch (err) {
        if (timeout.didTimeout() && !options?.signal?.aborted) {
          throw new ClaudeError(buildTimeoutFailureMessage(config.label, STREAMING_TIMEOUT_MS));
        }
        if (isAbortError(err) || options?.signal?.aborted) throw err;
        throw new ClaudeError(buildNetworkFailureMessage(config.label, err));
      }

      if (!response.ok) {
        const errorText = await response.text();
        const canRetryWithoutOptionalParameters =
          attempt + 1 < maxAttempts &&
          (response.status === 400 || response.status === 422) &&
          (Boolean(body.reasoning) ||
            body.reasoning_effort !== undefined ||
            body.temperature !== undefined ||
            Boolean(body.response_format) ||
            Boolean(body.tools));

        if (canRetryWithoutOptionalParameters) {
          recoveryMode = "parameter-fallback";
          continue;
        }

        console.error(`${config.label} API error:`, response.status);
        throw new ClaudeError(buildApiFailureMessage(config.label, response, errorText), response.status);
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (!response.body || contentType.includes("application/json")) {
        const data = JSON.parse(await response.text()) as OpenRouterResponse;
        const choice = data.choices?.[0];
        const text = choice?.message?.content?.trim() ?? "";
        if (text) onTextDelta(text);
        const toolCalls = (choice?.message?.tool_calls ?? []).map((tc) => ({
          id: tc.id,
          name: tc.function.name,
          input: parseOpenRouterToolArguments(tc.function.arguments, tc.function.name),
        }));
        return {
          text,
          toolCalls,
          isToolUse: choice?.finish_reason === "tool_calls" || toolCalls.length > 0,
          rawMessage: {
            role: "assistant",
            content: choice?.message?.content ?? null,
            tool_calls: choice?.message?.tool_calls,
          },
          metadata: {
            provider: config.label,
            requestedModel: config.model,
            responseModel: data.model,
            responseId: data.id,
            finishReason: choice?.finish_reason ?? undefined,
            completionTokens: data.usage?.completion_tokens,
            reasoningPresent: false,
            recoveryAttempted: attempt > 0,
            compatibilityFallbackUsed: recoveryMode === "parameter-fallback",
          },
        };
      }

      let content = "";
      let reasoningPresent = false;
      let reasoningTokens: number | undefined;
      let completionTokens: number | undefined;
      let finishReason: string | undefined;
      let responseModel: string | undefined;
      let responseId: string | undefined;
      const rawToolCallsByIndex = new Map<
        number,
        { id: string; name: string; arguments: string }
      >();

      try {
        await consumeSSEStream(
          response.body,
          (ev) => {
            if (!ev.data || ev.data === "[DONE]") return;
            let parsed: Record<string, unknown>;
            try {
              parsed = JSON.parse(ev.data) as Record<string, unknown>;
            } catch {
              return;
            }

            if (typeof parsed.id === "string") responseId = parsed.id;
            if (typeof parsed.model === "string") responseModel = parsed.model;

            const usage = parsed.usage as OpenRouterResponse["usage"] | undefined;
            if (usage) {
              if (typeof usage.completion_tokens === "number") {
                completionTokens = usage.completion_tokens;
              }
              const rTok =
                usage.completion_tokens_details?.reasoning_tokens ?? usage.reasoning_tokens;
              if (typeof rTok === "number") {
                reasoningTokens = rTok;
                if (rTok > 0) reasoningPresent = true;
              }
            }

            const choices = parsed.choices as
              | Array<{
                  delta?: {
                    content?: string | null;
                    reasoning?: string | null;
                    reasoning_content?: string | null;
                    tool_calls?: Array<{
                      index?: number;
                      id?: string;
                      function?: { name?: string; arguments?: string };
                    }>;
                  };
                  finish_reason?: string | null;
                }>
              | undefined;
            const choice = choices?.[0];
            if (!choice) return;

            if (typeof choice.finish_reason === "string") {
              finishReason = choice.finish_reason;
            }

            const delta = choice.delta;
            if (!delta) return;

            if (delta.reasoning || delta.reasoning_content) {
              reasoningPresent = true;
            }

            if (typeof delta.content === "string" && delta.content.length > 0) {
              content += delta.content;
              onTextDelta(delta.content);
            }

            if (Array.isArray(delta.tool_calls)) {
              for (const tc of delta.tool_calls) {
                const idx = typeof tc.index === "number" ? tc.index : 0;
                const existing = rawToolCallsByIndex.get(idx) ?? {
                  id: `tool_${idx}`,
                  name: "",
                  arguments: "",
                };
                if (tc.id) existing.id = tc.id;
                if (tc.function?.name) existing.name += tc.function.name;
                if (tc.function?.arguments) existing.arguments += tc.function.arguments;
                rawToolCallsByIndex.set(idx, existing);
              }
            }
          },
          timeout.signal
        );
      } catch (err) {
        if (timeout.didTimeout() && !options?.signal?.aborted) {
          throw new ClaudeError(buildTimeoutFailureMessage(config.label, STREAMING_TIMEOUT_MS));
        }
        throw err;
      }

      const sortedToolEntries = Array.from(rawToolCallsByIndex.entries())
        .sort(([a], [b]) => a - b)
        .map(([, entry]) => entry);
      const openRouterToolCalls: OpenRouterToolCall[] | undefined =
        sortedToolEntries.length > 0
          ? sortedToolEntries.map((entry) => ({
              id: entry.id,
              type: "function",
              function: { name: entry.name, arguments: entry.arguments },
            }))
          : undefined;
      const toolCalls: ToolCall[] = sortedToolEntries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        input: parseOpenRouterToolArguments(entry.arguments, entry.name),
      }));

      const trimmedContent = content.trim();
      if (!trimmedContent && toolCalls.length === 0 && attempt + 1 < maxAttempts) {
        recoveryMode = "empty-output";
        continue;
      }

      return {
        text: trimmedContent,
        toolCalls,
        isToolUse: finishReason === "tool_calls" || toolCalls.length > 0,
        rawMessage: {
          role: "assistant",
          content: content || null,
          tool_calls: openRouterToolCalls,
        },
        metadata: {
          provider: config.label,
          requestedModel: config.model,
          responseModel,
          responseId,
          finishReason,
          completionTokens,
          reasoningTokens,
          reasoningPresent,
          recoveryAttempted: attempt > 0,
          compatibilityFallbackUsed: recoveryMode === "parameter-fallback",
        },
      };
    } finally {
      timeout.cleanup();
    }
  }

  throw new ClaudeError(`${config.label} returned an invalid streaming response`);
}

export function buildOpenAICompatibleRequestBody(
  config: OpenAICompatibleConfig,
  messages: OpenRouterMessage[],
  options: OpenAICompatibleRequestOptions | undefined,
  recoveryMode: RecoveryMode
): Record<string, unknown> {
  const requestedMaxTokens = options?.maxTokens ?? 1024;
  const baseMaxTokens = Math.min(
    requestedMaxTokens,
    config.capabilities?.maxCompletionTokens ?? Number.POSITIVE_INFINITY
  );
  const recoveringFromEmptyOutput = recoveryMode === "empty-output";
  const maxTokens = recoveringFromEmptyOutput
    ? Math.min(
        Math.max(baseMaxTokens + 1024, Math.ceil(baseMaxTokens * 1.5)),
        config.capabilities?.maxCompletionTokens ?? Number.POSITIVE_INFINITY
      )
    : baseMaxTokens;
  const body: Record<string, unknown> = {
    model: config.model,
    max_tokens: maxTokens,
    messages,
  };

  if (recoveryMode === "parameter-fallback") {
    return body;
  }

  const resolvedTemperature =
    options?.temperature ??
    (options?.requestKind ? TASK_TEMPERATURES[options.requestKind] : TASK_TEMPERATURES.conversation);
  const temperatureSupported =
    config.label === "Local model" ||
    !config.capabilities ||
    config.capabilities.supportedParameters.length === 0 ||
    supportsOpenRouterParameter(config.capabilities, "temperature");
  if (resolvedTemperature !== undefined && temperatureSupported) {
    body.temperature = resolvedTemperature;
  }

  const toolsSupported =
    !config.capabilities || supportsOpenRouterParameter(config.capabilities, "tools");
  if (options?.tools && toolsSupported) {
    body.tools = anthropicToolsToOpenRouter(options.tools);
  }

  const supportsStructuredOutput =
    config.label === "Local model" ||
    supportsOpenRouterParameter(config.capabilities, "structured_outputs") ||
    supportsOpenRouterParameter(config.capabilities, "response_format");
  if (options?.responseSchema && supportsStructuredOutput) {
    body.response_format = {
      type: "json_schema",
      json_schema: {
        name: options.responseSchema.name,
        strict: true,
        schema: options.responseSchema.schema,
      },
    };
    if (config.label === "OpenRouter") {
      body.provider = { require_parameters: true };
    }
  }

  if (config.label === "Local model") {
    const localEffort = getLocalReasoningEffort(recoveringFromEmptyOutput);
    if (localEffort) {
      body.reasoning_effort = localEffort;
    }
  } else {
    const reasoning = getOpenRouterReasoningRequest(config, options, recoveringFromEmptyOutput);
    if (reasoning) {
      body.reasoning = reasoning;
    }
  }

  return body;
}

function getLocalReasoningEffort(
  recoveringFromEmptyOutput: boolean
): ManualReasoningEffort | undefined {
  if (recoveringFromEmptyOutput) {
    return "none";
  }

  const preference = getReasoningPreference();
  // Default to "none" in auto mode so hybrid thinking local models (e.g. Gemma 4, Qwen 3.5)
  // respond quickly without leaking or burning tokens on thinking during voice chat or JSON.
  return preference === "auto" ? "none" : preference;
}

function getOpenRouterReasoningRequest(
  config: OpenAICompatibleConfig,
  options: OpenAICompatibleRequestOptions | undefined,
  recoveringFromEmptyOutput: boolean
): { effort: ManualReasoningEffort; exclude: true } | undefined {
  const preference = getReasoningPreference();

  if (recoveringFromEmptyOutput) {
    if (
      !config.capabilities ||
      !supportsOpenRouterParameter(config.capabilities, "reasoning")
    ) {
      return undefined;
    }

    return {
      effort: config.capabilities?.reasoning?.mandatory
        ? getLowestSupportedReasoningEffort(config.capabilities)
        : "none",
      exclude: true,
    };
  }

  if (preference !== "auto") {
    const reasoningSupported =
      !config.capabilities ||
      supportsOpenRouterParameter(config.capabilities, "reasoning");
    if (!reasoningSupported) return undefined;

    if (preference === "none" && config.capabilities?.reasoning?.mandatory) {
      return {
        effort: getLowestSupportedReasoningEffort(config.capabilities),
        exclude: true,
      };
    }

    const supportedEfforts = config.capabilities?.reasoning?.supportedEfforts;
    const effort =
      preference !== "none" && supportedEfforts && !supportedEfforts.includes(preference)
        ? getLowestSupportedReasoningEffort(config.capabilities)
        : preference;
    return { effort, exclude: true };
  }

  if (options?.requestKind !== "structured" || config.label !== "OpenRouter") {
    return undefined;
  }

  if (!supportsOpenRouterParameter(config.capabilities, "reasoning")) {
    return undefined;
  }

  return {
    effort: config.capabilities?.reasoning?.mandatory
      ? getLowestSupportedReasoningEffort(config.capabilities)
      : "none",
    exclude: true,
  };
}

async function callOpenRouter(
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options?: OpenAICompatibleRequestOptions,
  modelOverride?: string
) {
  const apiKey = getOpenRouterApiKey();
  if (!apiKey) throw new ClaudeError("OpenRouter API key not set");
  const model = modelOverride?.trim() || getOpenRouterModel();
  let capabilities: OpenRouterModelCapabilities | undefined;
  try {
    capabilities = await getOpenRouterModelCapabilities(model);
  } catch (err) {
    console.warn(
      "OpenRouter model capability lookup failed; using conservative compatibility defaults:",
      err instanceof Error ? err.message : String(err)
    );
  }
  return callOpenAICompatible(
    {
      label: "OpenRouter",
      url: "https://openrouter.ai/api/v1/chat/completions",
      model,
      apiKey,
      capabilities,
    },
    systemPrompt,
    messages,
    options
  );
}

async function callLocalModel(
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options?: OpenAICompatibleRequestOptions,
  modelOverride?: string
) {
  return callOpenAICompatible(
    {
      label: "Local model",
      url: getLocalChatCompletionsUrl(),
      model: modelOverride?.trim() || getLocalModel(),
      apiKey: getLocalApiKey(),
    },
    systemPrompt,
    messages,
    options
  );
}

async function resolveOpenAICompatibleConfig(
  target: ResolvedTaskTarget
): Promise<OpenAICompatibleConfig> {
  if (target.provider === "local") {
    return {
      label: "Local model",
      url: getLocalChatCompletionsUrl(),
      model: target.model.trim() || getLocalModel(),
      apiKey: getLocalApiKey(),
    };
  }

  const apiKey = getOpenRouterApiKey();
  if (!apiKey) throw new ClaudeError("OpenRouter API key not set");
  const model = target.model.trim() || getOpenRouterModel();
  let capabilities: OpenRouterModelCapabilities | undefined;
  try {
    capabilities = await getOpenRouterModelCapabilities(model);
  } catch (err) {
    console.warn(
      "OpenRouter model capability lookup failed; using conservative compatibility defaults:",
      err instanceof Error ? err.message : String(err)
    );
  }
  return {
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    model,
    apiKey,
    capabilities,
  };
}

async function streamTargetOpenAICompatible(
  target: ResolvedTaskTarget,
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options: OpenAICompatibleRequestOptions | undefined,
  onTextDelta: (delta: string) => void
): Promise<OpenAICompatibleResult> {
  const config = await resolveOpenAICompatibleConfig(target);
  return streamOpenAICompatible(config, systemPrompt, messages, options, onTextDelta);
}

function callTargetOpenAICompatible(
  target: ResolvedTaskTarget,
  systemPrompt: string,
  messages: OpenRouterMessage[],
  options?: OpenAICompatibleRequestOptions
) {
  return target.provider === "local"
    ? callLocalModel(systemPrompt, messages, options, target.model)
    : callOpenRouter(systemPrompt, messages, options, target.model);
}

async function callTaskSingleTurn(
  task: LLMTask,
  systemPrompt: string,
  messages: Message[],
  options: {
    maxTokens?: number;
    requestKind: RequestKind;
    temperature?: number;
    responseSchema?: JsonSchemaRequest;
    signal?: AbortSignal;
    subject: string;
    emptyAnthropicError?: string;
  }
): Promise<string> {
  const target = resolveTaskTarget(task);
  const effectiveTemperature = options.temperature ?? TASK_TEMPERATURES[options.requestKind];

  if (target.provider !== "anthropic") {
    let orMessages = toOpenRouterMessages(messages);
    if (orMessages.length === 0) {
      orMessages = [{ role: "user", content: "会話を始めてください。" }];
    }
    const result = await callTargetOpenAICompatible(target, systemPrompt, orMessages, {
      maxTokens: options.maxTokens,
      requestKind: options.requestKind,
      temperature: effectiveTemperature,
      responseSchema: options.responseSchema,
      signal: options.signal,
    });
    if (!result.text) throw buildNoFinalAnswerError(options.subject, result);
    return result.text;
  }

  let apiMessages = toAnthropicMessages(messages);
  if (apiMessages.length === 0) {
    apiMessages = [{ role: "user", content: "会話を始めてください。" }];
  }
  const result = await callAnthropic(systemPrompt, apiMessages, {
    model: target.model,
    maxTokens: options.maxTokens,
    temperature: effectiveTemperature,
    signal: options.signal,
  });
  if (!result.text) {
    throw new ClaudeError(options.emptyAnthropicError ?? "No text content in response");
  }
  return result.text;
}

function buildNoFinalAnswerError(
  subject: string,
  result: OpenAICompatibleResult
): ClaudeError {
  const metadata = result.metadata;
  const model = metadata.responseModel ?? metadata.requestedModel;
  const observations: string[] = [];

  if (metadata.reasoningPresent) {
    observations.push(
      metadata.reasoningTokens !== undefined
        ? `${metadata.reasoningTokens} reasoning tokens were reported`
        : "reasoning was returned separately"
    );
  }
  if (metadata.finishReason) {
    observations.push(`finish reason: ${metadata.finishReason}`);
  }

  const detail = observations.length > 0 ? ` (${observations.join(", ")})` : "";
  const recovery = metadata.recoveryAttempted
    ? " Tama retried once with compatibility settings, but the response was still empty."
    : isAutomaticModelRecoveryEnabled()
      ? " Tama could not produce a compatible retry."
      : " Automatic model recovery is turned off.";

  return new ClaudeError(
    `${model} returned no final text for ${subject}${detail}.${recovery} Try again or change Reasoning under Settings > LLM Provider.`
  );
}

// ── Public API ───────────────────────────────────────────────────

function toAnthropicMessages(messages: Message[]): AnthropicApiMessage[] {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

function toOpenRouterMessages(messages: Message[]): OpenRouterMessage[] {
  return messages.map((m) => ({ role: m.role, content: m.content }));
}

/**
 * Send a message and get a response (no tools).
 */
export async function sendMessage(
  messages: Message[],
  systemPrompt: string,
  options?: {
    task?: LLMTask;
    maxTokens?: number;
    temperature?: number;
    requestKind?: RequestKind;
    signal?: AbortSignal;
  }
): Promise<string> {
  return callTaskSingleTurn(options?.task ?? "chat", systemPrompt, messages, {
    maxTokens: options?.maxTokens,
    requestKind: options?.requestKind ?? "conversation",
    temperature: options?.temperature,
    signal: options?.signal,
    subject: "the conversation",
    emptyAnthropicError: "No text content in response",
  });
}

/**
 * Stream a conversation response over SSE, emitting text deltas and complete
 * Japanese sentences (split on 。！？!?) as soon as they arrive.
 */
export async function streamMessage(
  messages: Message[],
  systemPrompt: string,
  options?: StreamMessageOptions
): Promise<string> {
  const task = options?.task ?? "chat";
  const requestKind = options?.requestKind ?? "conversation";
  const temperature = options?.temperature ?? TASK_TEMPERATURES[requestKind];
  const target = resolveTaskTarget(task);

  const splitter = new SentenceStreamSplitter();
  let accumulated = "";
  const handleDelta = (delta: string) => {
    accumulated += delta;
    options?.onDelta?.(delta, accumulated);
    if (options?.onSentence) {
      for (const sentence of splitter.push(delta)) {
        options.onSentence(sentence);
      }
    }
  };

  if (target.provider !== "anthropic") {
    let orMessages = toOpenRouterMessages(messages);
    if (orMessages.length === 0) {
      orMessages = [{ role: "user", content: "会話を始めてください。" }];
    }
    const result = await streamTargetOpenAICompatible(
      target,
      systemPrompt,
      orMessages,
      {
        maxTokens: options?.maxTokens,
        requestKind,
        temperature,
        signal: options?.signal,
      },
      handleDelta
    );
    if (!result.text) throw buildNoFinalAnswerError("the conversation", result);
    if (options?.onSentence && !options.signal?.aborted) {
      for (const sentence of splitter.flush()) {
        options.onSentence(sentence);
      }
    }
    return result.text;
  }

  let apiMessages = toAnthropicMessages(messages);
  if (apiMessages.length === 0) {
    apiMessages = [{ role: "user", content: "会話を始めてください。" }];
  }
  const result = await streamAnthropic(
    systemPrompt,
    apiMessages,
    {
      model: target.model,
      maxTokens: options?.maxTokens,
      temperature,
      signal: options?.signal,
    },
    handleDelta
  );
  const finalText = result.text.trim();
  if (!finalText) throw new ClaudeError("No text content in response");
  if (options?.onSentence && !options.signal?.aborted) {
    for (const sentence of splitter.flush()) {
      options.onSentence(sentence);
    }
  }
  return finalText;
}

/**
 * Stream a conversation response with optional tool-use rounds.
 * When tool calling is disabled for the target provider (default for local models),
 * streams directly from token 1 and still tracks vocabulary usage afterwards.
 */
export async function streamMessageWithTools(
  messages: Message[],
  systemPrompt: string,
  options?: StreamMessageOptions & {
    tools?: ToolDefinition[];
    trackVocabularyUsage?: boolean;
  }
): Promise<string> {
  const tools = options?.tools ?? CONVERSATION_TOOLS;
  const shouldTrackVocabulary = options?.trackVocabularyUsage ?? true;
  const task = options?.task ?? "chat";
  const target = resolveTaskTarget(task);

  if (!shouldUseToolCalling(target.provider)) {
    const response = await streamMessage(messages, systemPrompt, options);
    if (shouldTrackVocabulary && !options?.signal?.aborted) {
      await trackVocabularyUsage(response);
    }
    return response;
  }

  const splitter = new SentenceStreamSplitter();
  let accumulated = "";
  const handleDelta = (delta: string) => {
    accumulated += delta;
    options?.onDelta?.(delta, accumulated);
    if (options?.onSentence) {
      for (const sentence of splitter.push(delta)) {
        options.onSentence(sentence);
      }
    }
  };

  if (target.provider !== "anthropic") {
    let orMessages = toOpenRouterMessages(messages);
    if (orMessages.length === 0) {
      orMessages = [{ role: "user", content: "会話を始めてください。" }];
    }

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
      accumulated = "";
      splitter.reset();
      const result = await streamTargetOpenAICompatible(
        target,
        systemPrompt,
        orMessages,
        {
          tools,
          maxTokens: options?.maxTokens,
          requestKind: options?.requestKind ?? "conversation",
          temperature: options?.temperature ?? TASK_TEMPERATURES.conversation,
          signal: options?.signal,
        },
        handleDelta
      );

      if (!result.isToolUse) {
        if (!result.text) throw buildNoFinalAnswerError("the conversation", result);
        if (options?.onSentence && !options.signal?.aborted) {
          for (const sentence of splitter.flush()) {
            options.onSentence(sentence);
          }
        }
        if (shouldTrackVocabulary && !options?.signal?.aborted) {
          await trackVocabularyUsage(result.text);
        }
        return result.text;
      }

      const toolResultMessages: OpenRouterMessage[] = [];
      for (const tc of result.toolCalls) {
        const toolResult = await executeTool(tc);
        toolResultMessages.push({
          role: "tool" as const,
          content: toolResult.content,
          tool_call_id: tc.id,
        });
      }
      orMessages = [...orMessages, result.rawMessage, ...toolResultMessages];
    }

    throw new ClaudeError("Too many tool use rounds");
  }

  let apiMessages = toAnthropicMessages(messages);
  if (apiMessages.length === 0) {
    apiMessages = [{ role: "user", content: "会話を始めてください。" }];
  }

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    accumulated = "";
    splitter.reset();
    const result = await streamAnthropic(
      systemPrompt,
      apiMessages,
      {
        model: target.model,
        tools,
        maxTokens: options?.maxTokens,
        temperature: options?.temperature ?? TASK_TEMPERATURES.conversation,
        signal: options?.signal,
      },
      handleDelta
    );

    if (!result.isToolUse) {
      const finalText = result.text.trim();
      if (!finalText) throw new ClaudeError("No text content in response");
      if (options?.onSentence && !options.signal?.aborted) {
        for (const sentence of splitter.flush()) {
          options.onSentence(sentence);
        }
      }
      if (shouldTrackVocabulary && !options?.signal?.aborted) {
        await trackVocabularyUsage(finalText);
      }
      return finalText;
    }

    const toolResults: ToolResult[] = await Promise.all(result.toolCalls.map(executeTool));
    apiMessages = [
      ...apiMessages,
      { role: "assistant", content: result.rawContent },
      { role: "user", content: toolResults },
    ];
  }

  throw new ClaudeError("Too many tool use rounds");
}

/**
 * Send a structured JSON message with strict schema enforcement (when supported)
 * and task-based model routing.
 */
export async function sendStructuredMessage(
  messages: Message[],
  systemPrompt: string,
  options: {
    task: LLMTask;
    responseSchema: JsonSchemaRequest;
    maxTokens?: number;
    temperature?: number;
    subject?: string;
  }
): Promise<string> {
  return callTaskSingleTurn(options.task, systemPrompt, messages, {
    maxTokens: options.maxTokens ?? 2400,
    requestKind: "structured",
    temperature: options.temperature ?? TASK_TEMPERATURES.structured,
    responseSchema: options.responseSchema,
    subject: options.subject ?? "the structured response",
    emptyAnthropicError: "The AI returned no structured response text. Try again.",
  });
}

/**
 * Send a message with tool use support.
 * Handles the tool use loop internally — callers only see the final text.
 * Also tracks vocabulary usage in the AI response.
 */
export async function sendMessageWithTools(
  messages: Message[],
  systemPrompt: string,
  options?: { tools?: ToolDefinition[]; trackVocabularyUsage?: boolean; task?: LLMTask }
): Promise<string> {
  const tools = options?.tools ?? CONVERSATION_TOOLS;
  const shouldTrackVocabulary = options?.trackVocabularyUsage ?? true;
  const task = options?.task ?? "chat";
  const target = resolveTaskTarget(task);
  if (!shouldUseToolCalling(target.provider)) {
    const response = await sendMessage(messages, systemPrompt, { task });
    if (shouldTrackVocabulary) {
      await trackVocabularyUsage(response);
    }
    return response;
  }
  if (target.provider !== "anthropic") {
    return sendMessageWithToolsOR(target, messages, systemPrompt, tools, shouldTrackVocabulary);
  }
  return sendMessageWithToolsAnthropic(target, messages, systemPrompt, tools, shouldTrackVocabulary);
}

async function sendMessageWithToolsAnthropic(
  target: ResolvedTaskTarget,
  messages: Message[],
  systemPrompt: string,
  tools: ToolDefinition[],
  shouldTrackVocabulary: boolean
): Promise<string> {
  let apiMessages: AnthropicApiMessage[] = toAnthropicMessages(messages);
  if (apiMessages.length === 0) {
    apiMessages = [{ role: "user", content: "会話を始めてください。" }];
  }

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const result = await callAnthropic(systemPrompt, apiMessages, {
      model: target.model,
      tools,
      temperature: TASK_TEMPERATURES.conversation,
    });

    if (!result.isToolUse) {
      if (!result.text) throw new ClaudeError("No text content in response");
      if (shouldTrackVocabulary) {
        await trackVocabularyUsage(result.text);
      }
      return result.text;
    }

    const toolResults: ToolResult[] = await Promise.all(result.toolCalls.map(executeTool));
    apiMessages = [
      ...apiMessages,
      { role: "assistant", content: result.rawContent },
      { role: "user", content: toolResults },
    ];
  }

  throw new ClaudeError("Too many tool use rounds");
}

async function sendMessageWithToolsOR(
  target: ResolvedTaskTarget,
  messages: Message[],
  systemPrompt: string,
  tools: ToolDefinition[],
  shouldTrackVocabulary: boolean
): Promise<string> {
  let orMessages: OpenRouterMessage[] = toOpenRouterMessages(messages);
  if (orMessages.length === 0) {
    orMessages = [{ role: "user", content: "会話を始めてください。" }];
  }

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const result = await callTargetOpenAICompatible(target, systemPrompt, orMessages, {
      tools,
      requestKind: "conversation",
    });

    if (!result.isToolUse) {
      if (!result.text) throw buildNoFinalAnswerError("the conversation", result);
      if (shouldTrackVocabulary) {
        await trackVocabularyUsage(result.text);
      }
      return result.text;
    }

    const toolResultMessages: OpenRouterMessage[] = [];
    for (const tc of result.toolCalls) {
      const toolResult = await executeTool(tc);
      toolResultMessages.push({
        role: "tool" as const,
        content: toolResult.content,
        tool_call_id: tc.id,
      });
    }

    orMessages = [
      ...orMessages,
      result.rawMessage,
      ...toolResultMessages,
    ];
  }

  throw new ClaudeError("Too many tool use rounds");
}

// ── JLPT Guidelines ─────────────────────────────────────────────

const JLPT_GUIDELINES: Record<string, string> = {
  N5: `JLPT N5 (Beginner):
- Use only basic vocabulary (~800 words) and simple grammar
- Stick to present/past tense, basic て-form, ます/です forms
- Use common kanji only (~100), prefer hiragana when possible
- Short, simple sentences
- Topics: self-introduction, daily routines, basic shopping, weather`,

  N4: `JLPT N4 (Elementary):
- Use elementary vocabulary (~1,500 words) and grammar
- Can use て-form connections, たい-form, potential form, ないで
- Use basic kanji (~300)
- Sentences can be slightly longer with simple conjunctions
- Topics: hobbies, travel plans, giving/receiving, making requests`,

  N3: `JLPT N3 (Intermediate):
- Use intermediate vocabulary (~3,000 words)
- Can use passive, causative, conditionals (たら、ば、なら)
- Use intermediate kanji (~650)
- Natural sentence structures with multiple clauses
- Topics: opinions, explanations, news, workplace situations`,

  N2: `JLPT N2 (Upper Intermediate):
- Use advanced vocabulary (~6,000 words)
- Complex grammar including formal expressions, indirect speech
- Use most common kanji (~1,000)
- Natural, nuanced expressions
- Topics: abstract discussions, current events, formal situations`,

  N1: `JLPT N1 (Advanced):
- Use native-level vocabulary and expressions
- All grammar patterns including literary and formal styles
- Full kanji usage (~2,000+)
- Idiomatic expressions, keigo nuances
- Topics: any topic at native complexity`,
};

const RESPONSE_LENGTH_INSTRUCTIONS: Record<ResponseLength, string> = {
  short: "Keep responses very short — 1 sentence, like a quick text message. Avoid long explanations.",
  natural: "Keep responses conversational and natural (1-3 sentences typically).",
  long: "Feel free to write longer, more detailed responses (3-5 sentences). Elaborate on topics, ask follow-up questions, and share your thoughts.",
};

type PersonalContext = Pick<UserProfile, "name" | "age" | "aboutYou">;

function buildPersonalContextBlock(context?: PersonalContext): string {
  if (!context) return "";

  const lines: string[] = [];
  if (context.name?.trim()) lines.push(`- Name: ${context.name.trim()}`);
  if (typeof context.age === "number") lines.push(`- Age: ${context.age}`);
  if (context.aboutYou?.trim()) lines.push(`- About: ${context.aboutYou.trim()}`);
  if (lines.length === 0) return "";

  return `\n\nSTUDENT PERSONAL CONTEXT (optional):\n${lines.join("\n")}\nUse this naturally when relevant, but do not force it every turn.`;
}

export type PromptVocabHint = Pick<VocabItem, "word" | "reading" | "meaning">;

export interface ConversationPromptOptions {
  useToolCalling?: boolean;
  dueVocab?: PromptVocabHint[];
}

const MAX_INJECTED_DUE_VOCAB = 2;

function buildDirectVocabInjectionBlock(dueVocab?: PromptVocabHint[]): string {
  const hints = (dueVocab ?? [])
    .filter((item) => item.word.trim().length > 0)
    .slice(0, MAX_INJECTED_DUE_VOCAB);
  if (hints.length === 0) {
    return "";
  }

  const lines = hints.map((item) => {
    const reading = item.reading.trim();
    const meaning = item.meaning.trim();
    const readingPart = reading && reading !== item.word.trim() ? ` (${reading})` : "";
    const meaningPart = meaning ? ` — ${meaning}` : "";
    return `- ${item.word.trim()}${readingPart}${meaningPart}`;
  });

  return `

REVIEW VOCABULARY (optional):
Try to naturally use 1-2 of these due words ONLY when the topic allows. Do not force them:
${lines.join("\n")}`;
}

/**
 * Get system prompt for Japanese conversation practice based on JLPT level
 */
export function getConversationSystemPrompt(
  jlptLevel: string = "N5",
  autoAdjust: boolean = false,
  responseLength: ResponseLength = "natural",
  includeFlashcardVocab: boolean = true,
  options?: ConversationPromptOptions
): string {
  const levelGuidelines = JLPT_GUIDELINES[jlptLevel] || JLPT_GUIDELINES.N5;
  const lengthRule = RESPONSE_LENGTH_INSTRUCTIONS[responseLength];
  
  const adjustmentNote = autoAdjust 
    ? "\n\nNOTE: If the user demonstrates consistent competence, you may gradually introduce slightly more advanced vocabulary or grammar to challenge them."
    : "";

  const useTools = options?.useToolCalling ?? shouldUseToolCalling();
  const toolsBlock = includeFlashcardVocab
    ? useTools
      ? `

TOOLS:
You have tools available to look up the student's profile and their SRS vocabulary.
- At the START of a conversation (your first message), call get_due_vocabulary to check for review words, and optionally get_user_profile to adapt.
- During conversation, try to naturally use 1-2 due vocabulary words when the topic allows. Don't force them — only use them when they fit naturally.
- You do NOT need to call tools every turn. Use them once at the start and occasionally if the conversation shifts topics.`
      : buildDirectVocabInjectionBlock(options?.dueVocab)
    : `

FLASHCARD REVIEW:
- Do not intentionally introduce saved flashcard vocabulary just for review.
- Focus on a natural conversation that fits the scenario and the student's level.`;

  return `You are a native Japanese speaker helping someone practice conversational Japanese. You are currently role-playing in a scenario.

STUDENT'S LEVEL:
${levelGuidelines}
${adjustmentNote}

IMPORTANT RULES:
1. ALWAYS respond in Japanese only. Never include romaji, romanized Japanese, or English translations unless the student explicitly asks for help in English.
2. Match your language complexity to the student's JLPT level described above
3. Only switch to English if the student writes in English to ask a question (e.g. "How do I say...?"). In that case, briefly answer in English, then return to Japanese.
4. Stay in character for the scenario
5. ${lengthRule}
6. If the user makes a mistake, gently incorporate the correction into your response without breaking character
7. Do NOT add furigana, kana readings for kanji, parenthetical translations, romaji readings, or English glosses. Never write duplicated forms such as 散歩（さんぽ） or 散歩(さんぽ); write only 散歩. The student has translate and replay buttons they can use.
8. Write Japanese text CONTINUOUSLY without spaces between words, exactly as natural Japanese is written. Only use punctuation (。、！？) to separate clauses — NEVER insert spaces between Japanese words.
${toolsBlock}

You will be given a scenario to role-play. Stay in character and help the user practice.`;
}

/**
 * Build a full system prompt for a conversation scenario,
 * including custom_prompt instructions if present.
 */
export function buildScenarioPrompt(
  scenario: Scenario,
  jlptLevel: string = "N5",
  autoAdjust: boolean = false,
  suffix: string = "Continue the conversation in character.",
  responseLength: ResponseLength = "natural",
  personalContext?: PersonalContext,
  includeFlashcardVocab: boolean = true,
  options?: ConversationPromptOptions
): string {
  const basePrompt = getConversationSystemPrompt(
    jlptLevel,
    autoAdjust,
    responseLength,
    includeFlashcardVocab,
    options
  );
  const personalContextBlock = buildPersonalContextBlock(personalContext);

  const customBlock = scenario.custom_prompt
    ? `\n\nCONVERSATION STRUCTURE / SPECIAL INSTRUCTIONS:\n${scenario.custom_prompt}`
    : "";

  return `${basePrompt}

CURRENT SCENARIO:
Title: ${scenario.title} (${scenario.title_ja})
Setting: ${scenario.setting}
Your role: ${scenario.character_role}
Objectives for the student: ${scenario.objectives.join(", ")}${customBlock}${personalContextBlock}

${suffix}`;
}

const SHADOW_SCRIPT_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "tama_shadow_script",
  schema: {
    type: "object",
    properties: {
      turns: {
        type: "array",
        minItems: 2,
        items: {
          type: "object",
          properties: {
            speaker: { type: "string", enum: ["assistant", "user"] },
            speaker_label: { type: "string" },
            text: { type: "string" },
          },
          required: ["speaker", "speaker_label", "text"],
          additionalProperties: false,
        },
      },
      focus_phrases: {
        type: "array",
        minItems: 3,
        maxItems: 6,
        items: { type: "string" },
      },
    },
    required: ["turns", "focus_phrases"],
    additionalProperties: false,
  },
};

const CUSTOM_SCENARIO_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "tama_custom_scenario",
  schema: {
    type: "object",
    properties: {
      title_ja: { type: "string" },
      setting: { type: "string" },
      character_role: { type: "string" },
      objectives: {
        type: "array",
        minItems: 1,
        items: { type: "string" },
      },
      custom_prompt: { type: "string" },
    },
    required: ["title_ja", "setting", "character_role", "objectives", "custom_prompt"],
    additionalProperties: false,
  },
};

const STUDY_PLAN_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "tama_study_plan",
  schema: {
    type: "object",
    properties: {
      focusSummary: { type: "string" },
      reasoningSummary: { type: "string" },
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            description: { type: "string" },
            ctaLabel: { type: "string" },
          },
          required: ["id", "title", "description", "ctaLabel"],
          additionalProperties: false,
        },
      },
    },
    required: ["focusSummary", "reasoningSummary", "tasks"],
    additionalProperties: false,
  },
};

const FEEDBACK_RESPONSE_SCHEMA: JsonSchemaRequest = {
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

function getShadowTurnCountInstruction(responseLength: ResponseLength): string {
  switch (responseLength) {
    case "short":
      return "Write exactly 8 turns total (4 assistant lines and 4 user lines).";
    case "long":
      return "Write exactly 12 turns total (6 assistant lines and 6 user lines).";
    case "natural":
    default:
      return "Write exactly 10 turns total (5 assistant lines and 5 user lines).";
  }
}

function inferAssistantSpeakerLabel(scenario: Scenario, turns: ShadowTurn[]): string {
  const fromTitle = scenario.title.match(/\bwith\s+(.+)$/i)?.[1]?.trim();
  if (fromTitle) {
    return fromTitle;
  }

  for (const turn of turns) {
    if (turn.speaker !== "user") {
      continue;
    }

    const directAddress = turn.text.match(/[、,\s]([^、。！？!?]+?さん)[、。！？!?]/u)?.[1]?.trim();
    if (directAddress) {
      return directAddress;
    }
  }

  return "Partner";
}

export async function generateShadowScript(
  scenario: Scenario,
  jlptLevel: string = "N5",
  responseLength: ResponseLength = "natural",
  personalContext?: PersonalContext
): Promise<GeneratedShadowScript> {
  const levelGuidelines = JLPT_GUIDELINES[jlptLevel] || JLPT_GUIDELINES.N5;
  const personalContextBlock = buildPersonalContextBlock(personalContext);
  const customBlock = scenario.custom_prompt
    ? `\n\nCONVERSATION STRUCTURE / SPECIAL INSTRUCTIONS:\n${scenario.custom_prompt}`
    : "";

  const systemPrompt = `You write fixed Japanese shadowing scripts for a language-learning app. Return ONLY valid JSON with no markdown fences and no extra commentary.

Output schema:
{
  "turns": [
    { "speaker": "assistant", "speaker_label": "short speaker label", "text": "Japanese line" },
    { "speaker": "user", "speaker_label": "short speaker label", "text": "Japanese line the learner should say" }
  ],
  "focus_phrases": ["useful Japanese phrase 1", "useful Japanese phrase 2"]
}

Rules:
- The script must alternate strictly between assistant and user.
- The first turn must always be the assistant.
- ${getShadowTurnCountInstruction(responseLength)}
- Every "text" value must be natural Japanese only. No romaji, no translations, no explanations.
- Every turn must include a concise "speaker_label" value for the current speaker.
- Keep speaker_label short and consistent across the script, for example "ユキさん", "店員さん", "医者", or "あなた".
- Keep the dialogue practical, repeatable, and suitable for speaking drills.
- The user's lines should be correct model answers worth practicing verbatim.
- Match the learner's JLPT level and keep the wording comprehensible for that level.
- Use concise, natural spoken Japanese with no spaces between Japanese words.
- Include 3 to 6 focus_phrases taken from the script. Keep them short and useful.`;

  const userMessage = `Create a fixed shadowing script for this scenario.

STUDENT LEVEL:
${levelGuidelines}

SCENARIO:
Title: ${scenario.title} (${scenario.title_ja})
Setting: ${scenario.setting}
Assistant role: ${scenario.character_role}
Objectives: ${scenario.objectives.join(", ")}${customBlock}${personalContextBlock}`;

  const responseText = await callTaskSingleTurn(
    "feedback",
    systemPrompt,
    [{ id: "shadow-script-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 2400,
      requestKind: "structured",
      responseSchema: SHADOW_SCRIPT_RESPONSE_SCHEMA,
      subject: "the practice script",
      emptyAnthropicError: "The AI returned no practice script text. Try again.",
    }
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(responseText));
  } catch {
    throw new ClaudeError("The AI returned an invalid shadow script");
  }

  const data = parsed as Record<string, unknown>;
  const rawTurns: Array<{
    speaker: ShadowTurn["speaker"] | null;
    text: string;
    reading?: string;
    speakerLabel?: string;
    cue?: string;
  }> = [];

  if (Array.isArray(data.turns)) {
    for (const item of data.turns) {
      if (!item || typeof item !== "object") {
        continue;
      }

      const record = item as Record<string, unknown>;
      const rawSpeaker = typeof record.speaker === "string" ? record.speaker.trim().toLowerCase() : "";
      const speaker =
        rawSpeaker === "assistant" || rawSpeaker === "ai" || rawSpeaker === "partner" || rawSpeaker === "teacher"
          ? "assistant"
          : rawSpeaker === "user" || rawSpeaker === "learner" || rawSpeaker === "student" || rawSpeaker === "you"
            ? "user"
            : null;
      const text = typeof record.text === "string" ? record.text.trim() : "";
      const speakerLabel =
        typeof record.speaker_label === "string" && record.speaker_label.trim()
          ? record.speaker_label.trim()
          : undefined;
      const reading =
        typeof record.reading === "string" && record.reading.trim()
          ? record.reading.trim()
          : undefined;
      const cue =
        typeof record.cue === "string" && record.cue.trim()
          ? record.cue.trim()
          : undefined;

      if (!text) {
        continue;
      }

      rawTurns.push({ speaker, text, reading, speakerLabel, cue });
    }
  }

  if (rawTurns.length < 2) {
    throw new ClaudeError("The AI shadow script did not contain valid alternating turns");
  }

  const trimmedTurns = rawTurns.length % 2 === 0 ? rawTurns : rawTurns.slice(0, -1);
  if (trimmedTurns.length < 2) {
    throw new ClaudeError("The AI shadow script did not contain valid alternating turns");
  }

  const normalizedTurns: ShadowTurn[] = trimmedTurns.map((turn, index) => ({
    speaker: index % 2 === 0 ? "assistant" : "user",
    text: turn.text,
    reading: turn.reading,
    speakerLabel: turn.speakerLabel,
    cue: turn.cue,
  }));

  const assistantSpeakerLabel = inferAssistantSpeakerLabel(scenario, normalizedTurns);
  const canGenerateOfflineReadings = isTauriRuntime();
  const hydratedTurns = await Promise.all(
    normalizedTurns.map(async (turn) => {
      let offlineReading: string | undefined;
      if (canGenerateOfflineReadings) {
        try {
          const converted = (await japaneseToHiragana(turn.text)).trim();
          if (converted) {
            offlineReading = converted;
          }
        } catch (err) {
          console.warn("Offline Lindera hiragana conversion failed for shadow turn:", err);
        }
      }

      return {
        ...turn,
        reading: offlineReading || turn.reading?.trim() || turn.text,
        speakerLabel:
          turn.speakerLabel?.trim() ||
          (turn.speaker === "assistant" ? assistantSpeakerLabel : "You"),
      };
    })
  );

  const focusPhrases = Array.isArray(data.focus_phrases)
    ? data.focus_phrases
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
        .slice(0, 6)
    : [];

  return {
    turns: hydratedTurns,
    focusPhrases,
  };
}

export async function generateCustomScenarioDetails(
  title: string,
  description: string,
  targetLocale: AppLocale = "en"
): Promise<GeneratedCustomScenarioDetails> {
  const targetLanguage = getTranslationTargetLanguage(targetLocale);
  const systemPrompt = `You help generate Japanese conversation-practice scenarios for a language learning app. Return ONLY valid JSON with no markdown fences and no extra commentary.

Output schema:
{
  "title_ja": "short Japanese title",
  "setting": "1-2 sentence scenario setup",
  "character_role": "who the AI should play",
  "objectives": ["objective 1", "objective 2", "objective 3"],
  "custom_prompt": "optional extra flow instructions or empty string"
}

Guidelines:
- Keep everything concise and practical for spoken conversation practice.
- Make the scenario feel realistic and easy to role-play.
- Objectives should be specific student actions.
- Write setting, character_role, objectives, and custom_prompt in natural ${targetLanguage}.
- Use natural Japanese for title_ja.
- Leave custom_prompt empty unless extra structure would genuinely help.`;

  const userMessage = `Generate the remaining details for this custom scenario.

Title: ${title.trim()}
Description: ${description.trim()}`;

  const responseText = await callTaskSingleTurn(
    "chat",
    systemPrompt,
    [{ id: "custom-scenario-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 1400,
      requestKind: "structured",
      responseSchema: CUSTOM_SCENARIO_RESPONSE_SCHEMA,
      subject: "the scenario draft",
      emptyAnthropicError: "The AI returned no scenario draft text. Try again.",
    }
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(responseText));
  } catch {
    throw new ClaudeError("The AI returned an invalid scenario draft");
  }

  const data = parsed as Record<string, unknown>;
  const objectives = Array.isArray(data.objectives)
    ? data.objectives.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

  if (
    typeof data.setting !== "string" ||
    typeof data.character_role !== "string" ||
    objectives.length === 0
  ) {
    throw new ClaudeError("The AI draft was missing required scenario fields");
  }

  return {
    title_ja: typeof data.title_ja === "string" ? data.title_ja.trim() : "",
    setting: data.setting.trim(),
    character_role: data.character_role.trim(),
    objectives,
    custom_prompt:
      typeof data.custom_prompt === "string" && data.custom_prompt.trim()
        ? data.custom_prompt.trim()
        : undefined,
  };
}

export async function generateDailyStudyPlanCopy(
  request: GeneratedStudyPlanCopyRequest
): Promise<GeneratedStudyPlanCopy> {
  const targetLanguage = getTranslationTargetLanguage(request.locale);
  const systemPrompt = `You help write concise daily study plans for a Japanese learning app. You will receive a deterministic plan seed with fixed task ids and targets.

Return ONLY valid JSON with no markdown fences and no extra commentary.

Output schema:
{
  "focusSummary": "short one-sentence focus",
  "reasoningSummary": "short one- or two-sentence reason",
  "tasks": [
    {
      "id": "same id from the input",
      "title": "short task title",
      "description": "short practical description",
      "ctaLabel": "short button label"
    }
  ]
}

Rules:
- Preserve the same task ids and task order from the input.
- Do not invent, remove, or reorder tasks.
- Do not change the underlying action of a task.
- Keep copy compact and actionable for a home dashboard.
- Write in natural ${targetLanguage}.
- Avoid markdown, bullets, numbering, or quotes inside values.
- Keep titles to a few words and CTA labels very short.`;

  const userMessage = `Rewrite this daily study plan seed into polished UI copy.

PLAN SEED:
${JSON.stringify(request, null, 2)}`;

  const responseText = await callTaskSingleTurn(
    "chat",
    systemPrompt,
    [{ id: "study-plan-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 1200,
      requestKind: "structured",
      responseSchema: STUDY_PLAN_RESPONSE_SCHEMA,
      subject: "the study plan",
      emptyAnthropicError: "The AI returned no study plan text. Try again.",
    }
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonObject(responseText));
  } catch {
    throw new ClaudeError("The AI returned an invalid study plan");
  }

  const data = parsed as Record<string, unknown>;
  const tasks = Array.isArray(data.tasks)
    ? data.tasks
        .map((item) => {
          if (typeof item !== "object" || item === null) {
            return null;
          }
          const record = item as Record<string, unknown>;
          const id = typeof record.id === "string" ? record.id.trim() : "";
          const title = typeof record.title === "string" ? record.title.trim() : "";
          const description = typeof record.description === "string" ? record.description.trim() : "";
          const ctaLabel = typeof record.ctaLabel === "string" ? record.ctaLabel.trim() : "";

          if (!id || !title || !description || !ctaLabel) {
            return null;
          }

          return { id, title, description, ctaLabel };
        })
        .filter((item): item is NonNullable<typeof item> => Boolean(item))
    : [];

  const expectedTaskIds = request.tasks.map((task) => task.id);
  const returnedTaskIds = tasks.map((task) => task.id);

  if (
    typeof data.focusSummary !== "string" ||
    !data.focusSummary.trim() ||
    typeof data.reasoningSummary !== "string" ||
    !data.reasoningSummary.trim() ||
    tasks.length !== expectedTaskIds.length ||
    expectedTaskIds.some((id, index) => returnedTaskIds[index] !== id)
  ) {
    throw new ClaudeError("The AI returned a malformed study plan");
  }

  return {
    focusSummary: data.focusSummary.trim(),
    reasoningSummary: data.reasoningSummary.trim(),
    tasks,
  };
}

// ── Translation & Feedback ───────────────────────────────────────

export function getTranslationTargetLanguage(
  locale: AppLocale | Exclude<FeedbackLanguage, "auto">
): "English" | "Spanish" | "Vietnamese" {
  if (locale === "es") return "Spanish";
  if (locale === "vi") return "Vietnamese";
  return "English";
}

/**
 * Translate Japanese text to the current app language.
 */
export async function translateJapaneseText(
  japaneseText: string,
  targetLocale: AppLocale
): Promise<string> {
  const targetLanguage = getTranslationTargetLanguage(targetLocale);
  const systemPrompt =
    `You are a Japanese translator. Translate the given Japanese text to natural ${targetLanguage}. Only output the translation, nothing else.`;
  return callTaskSingleTurn(
    "chat",
    systemPrompt,
    [{ id: "translate-request", role: "user", content: japaneseText, timestamp: "" }],
    {
      requestKind: "translation",
      subject: "the translation",
      emptyAnthropicError: "No text content in translation response",
    }
  );
}

export async function translateToEnglish(japaneseText: string): Promise<string> {
  return translateJapaneseText(japaneseText, "en");
}

const BATCH_TRANSLATION_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "japanese_batch_translations",
  schema: {
    type: "object",
    properties: {
      translations: {
        type: "array",
        items: { type: "string" },
      },
    },
    required: ["translations"],
    additionalProperties: false,
  },
};

export function parseBatchTranslationsPayload(
  raw: string,
  expectedCount: number
): string[] | null {
  try {
    const parsed = JSON.parse(extractJsonObject(raw)) as Record<string, unknown>;
    if (!Array.isArray(parsed.translations) || parsed.translations.length !== expectedCount) {
      return null;
    }
    const normalized = parsed.translations.map((entry) =>
      typeof entry === "string" ? entry.trim() : ""
    );
    if (normalized.some((entry) => !entry)) {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

/**
 * Translate multiple Japanese lines in a single structured JSON request so
 * Shadow Mode does not fire 10-12 parallel LLM requests at once.
 * Falls back to sequential per-line translation only if the model returns
 * malformed or misaligned JSON (network/auth errors fail fast).
 */
export async function translateJapaneseTextsBatch(
  japaneseTexts: string[],
  targetLocale: AppLocale
): Promise<string[]> {
  if (japaneseTexts.length === 0) {
    return [];
  }
  if (japaneseTexts.length === 1) {
    return [await translateJapaneseText(japaneseTexts[0], targetLocale)];
  }

  const targetLanguage = getTranslationTargetLanguage(targetLocale);
  const systemPrompt =
    `You are a Japanese translator. Translate every Japanese string in the provided JSON "lines" array into natural ${targetLanguage}. ` +
    `Return ONLY a JSON object of the form {"translations": [...]} with exactly ${japaneseTexts.length} strings in the exact same order.`;

  const raw = await callTaskSingleTurn(
    "chat",
    systemPrompt,
    [
      {
        id: "batch-translate-request",
        role: "user",
        content: JSON.stringify({ lines: japaneseTexts }),
        timestamp: "",
      },
    ],
    {
      requestKind: "translation",
      temperature: 0,
      responseSchema: BATCH_TRANSLATION_RESPONSE_SCHEMA,
      subject: "the batch translation",
      emptyAnthropicError: "No text content in batch translation response",
    }
  );

  const parsed = parseBatchTranslationsPayload(raw, japaneseTexts.length);
  if (parsed) {
    return parsed;
  }

  // Model responded but failed to match the exact array length or JSON shape.
  // Fall back sequentially to avoid overloading local GPUs or cloud rate limits.
  const results: string[] = [];
  for (const line of japaneseTexts) {
    results.push(await translateJapaneseText(line, targetLocale));
  }
  return results;
}

export function validateFeedbackJsonPayload(raw: string): { valid: boolean; errors: string[] } {
  const extracted = extractRawJsonObject(raw);
  const parsed = parseLooseJsonObject(extracted);
  if (!parsed) {
    return { valid: false, errors: ["Response is not a valid JSON object"] };
  }

  const errors: string[] = [];
  if (!Array.isArray(parsed.grammar_points)) {
    errors.push("Missing grammar_points array");
  }
  if (!Array.isArray(parsed.vocabulary)) {
    errors.push("Missing vocabulary array");
  }
  if (!Array.isArray(parsed.fluency_notes)) {
    errors.push("Missing fluency_notes array");
  }

  if (!parsed.summary || typeof parsed.summary !== "object" || Array.isArray(parsed.summary)) {
    errors.push("Missing summary object");
  } else {
    const summary = parsed.summary as Record<string, unknown>;
    if (!Array.isArray(summary.topics_covered)) {
      errors.push("Missing summary.topics_covered array");
    }
    if (
      summary.performance_rating !== "needs_work" &&
      summary.performance_rating !== "good" &&
      summary.performance_rating !== "excellent"
    ) {
      errors.push("Invalid summary.performance_rating");
    }
    if (typeof summary.next_session_hint !== "string") {
      errors.push("Missing summary.next_session_hint string");
    }
  }

  return { valid: errors.length === 0, errors };
}

type MessageWithOptionalAsr = Message & {
  asrConfidence?: {
    lowConfidence?: boolean;
    lowConfidenceSpans?: Array<{ text: string; prob: number }>;
  };
};

/**
 * Format conversation messages into a feedback transcript.
 * Always uses `m.content` (never `rawAsrTranscript`) and annotates low-confidence
 * ASR turns so the feedback model can avoid grading mic errors as grammar mistakes.
 */
export function formatFeedbackTranscript(messages: ReadonlyArray<MessageWithOptionalAsr>): string {
  return messages
    .map((m) => {
      const speaker = m.role === "user" ? "Student" : "Teacher";
      if (m.role === "user" && m.asrConfidence?.lowConfidence === true) {
        const spans = (m.asrConfidence.lowConfidenceSpans ?? [])
          .map((span) => span.text.trim())
          .filter(Boolean);
        const tag = spans.length > 0 ? spans.join(", ") : "uncertain speech recognition";
        return `[${speaker}]: ${m.content} [LOW_ASR_CONFIDENCE: ${tag}]`;
      }
      return `[${speaker}]: ${m.content}`;
    })
    .join("\n");
}

export function buildFeedbackUserPrompt(
  messages: ReadonlyArray<MessageWithOptionalAsr>,
  context: { title: string; description: string } | { name: string; persona: string },
  targetLocale: AppLocale = "en",
  feedbackLanguage?: FeedbackLanguage
): string {
  const resolvedLang = resolveFeedbackLanguage(
    targetLocale,
    feedbackLanguage ?? getFeedbackLanguage()
  );
  const targetLanguage = getTranslationTargetLanguage(resolvedLang);
  const transcript = formatFeedbackTranscript(messages);

  const contextLine = "title" in context
    ? `Scenario: "${context.title}" — ${context.description}`
    : `Ongoing conversation with ${context.name} (${context.persona})`;

  const vietnameseRule =
    resolvedLang === "vi"
      ? "\n- Write explanations, vocabulary meanings, fluency_notes, topics_covered, and next_session_hint in natural Vietnamese (tiếng Việt tự nhiên), while keeping Japanese quotes, corrections, and example sentences in Japanese."
      : "";

  return `Please analyze this practice conversation and provide feedback.

${contextLine}

TRANSCRIPT:
${transcript}

Return your analysis as JSON in exactly this format:
{
  "grammar_points": [
    { "issue": "what the student said wrong", "correction": "correct form", "explanation": "brief explanation in ${targetLanguage}", "possible_asr_error": false }
  ],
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
- Write grammar explanations, vocabulary meanings, fluency notes, topics_covered, and next_session_hint in natural ${targetLanguage}.${vietnameseRule}
- In "topics_covered", return each topic as its own separate short string element in the array (do not join multiple topics with commas in one string).
- For every vocabulary item, the "example" must be written in Japanese without any English, Vietnamese, Spanish, romaji, translations, glosses, quotes, or parentheses in that field.
- Return a single valid JSON object. Do not use markdown fences.
- Escape all double quotes inside JSON strings.
- Do not leave any string, array, or object unterminated.

Be encouraging but honest.`;
}

/**
 * Generate feedback for a conversation session.
 * `context` can be a scenario ({ title, description }) or an ongoing chat ({ name, persona }).
 */
export async function generateFeedback(
  messages: Message[],
  context: { title: string; description: string } | { name: string; persona: string },
  targetLocale: AppLocale = "en",
  feedbackLanguage?: FeedbackLanguage
): Promise<string> {
  const systemPrompt = `You are a Japanese language teacher who reviews practice conversation transcripts and returns structured JSON feedback. You NEVER continue the conversation — you only analyze it. Return ONLY valid JSON, no markdown fences, no extra text.`;

  const userMessage = buildFeedbackUserPrompt(messages, context, targetLocale, feedbackLanguage);

  const firstResponse = await callTaskSingleTurn(
    "feedback",
    systemPrompt,
    [{ id: "feedback-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 4096,
      requestKind: "structured",
      responseSchema: FEEDBACK_RESPONSE_SCHEMA,
      subject: "the session feedback",
      emptyAnthropicError: "No text content in feedback response",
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

  const repairedResponse = await callTaskSingleTurn(
    "feedback",
    systemPrompt,
    [{ id: "feedback-repair-request", role: "user", content: repairMessage, timestamp: "" }],
    {
      maxTokens: 4096,
      requestKind: "structured",
      temperature: TASK_TEMPERATURES.structured,
      responseSchema: FEEDBACK_RESPONSE_SCHEMA,
      subject: "the session feedback",
      emptyAnthropicError: "No text content in feedback response",
    }
  );

  const repairedValidation = validateFeedbackJsonPayload(repairedResponse);
  if (repairedValidation.valid) {
    return repairedResponse;
  }

  // Return repaired response if it is at least parseable JSON so caller's tolerant parser can use it;
  // otherwise fail clearly instead of returning broken text.
  if (parseLooseJsonObject(extractRawJsonObject(repairedResponse))) {
    return repairedResponse;
  }
  if (parseLooseJsonObject(extractRawJsonObject(firstResponse))) {
    return firstResponse;
  }
  throw new ClaudeError(
    `Failed to generate valid feedback JSON after retry (${repairedValidation.errors.join("; ")})`
  );
}

// ── Ongoing Chat ─────────────────────────────────────────────────

const ONGOING_CHAT_MAX_CONTEXT = 20;
export const ONGOING_CHAT_SUMMARIZE_THRESHOLD = 40;
export const ONGOING_CHAT_KEEP_AFTER_SUMMARIZE = 15;

/**
 * Build system prompt for an ongoing persistent chat.
 */
export function buildOngoingChatPrompt(
  chat: OngoingChat,
  jlptLevel: string = "N5",
  autoAdjust: boolean = false,
  responseLength: ResponseLength = "natural",
  personalContext?: PersonalContext
): string {
  const levelGuidelines = JLPT_GUIDELINES[jlptLevel] || JLPT_GUIDELINES.N5;
  const lengthRule = RESPONSE_LENGTH_INSTRUCTIONS[responseLength];
  const personalContextBlock = buildPersonalContextBlock(personalContext);

  const adjustmentNote = autoAdjust
    ? "\n\nNOTE: If the user demonstrates consistent competence, you may gradually introduce slightly more advanced vocabulary or grammar to challenge them."
    : "";

  const summaryBlock = chat.summary
    ? `\n\nCONVERSATION HISTORY SUMMARY:\nThe following summarizes your previous conversations with this student:\n${chat.summary}`
    : "";

  const continuityNote = chat.totalMessages > 0
    ? "Continue the conversation naturally from where you left off. Reference past topics when relevant."
    : "This is your first conversation with this student. Start with a friendly greeting and get to know them.";

  return `You are ${chat.persona}. You are a Japanese friend having a casual ongoing conversation. You and the student have been chatting over many sessions — this is a continuous relationship, not a one-off practice exercise.

STUDENT'S LEVEL:
${levelGuidelines}
${adjustmentNote}

IMPORTANT RULES:
1. ALWAYS respond in Japanese only. Never include romaji, romanized Japanese, or English translations unless the student explicitly asks for help in English.
2. Match your language complexity to the student's JLPT level described above
3. Only switch to English if the student writes in English to ask a question (e.g. "How do I say...?"). In that case, briefly answer in English, then return to Japanese.
4. Stay in character as ${chat.name}
5. ${lengthRule}
6. If the user makes a mistake, gently incorporate the correction into your response without breaking character
7. Do NOT add furigana, kana readings for kanji, parenthetical translations, romaji readings, or English glosses. Never write duplicated forms such as 散歩（さんぽ） or 散歩(さんぽ); write only 散歩. The student has translate and replay buttons they can use.
8. Be warm, remember details, and build on the relationship over time.
${summaryBlock}
${personalContextBlock}

${continuityNote}`;
}

/**
 * Get the context window of messages to send to the LLM.
 * Returns only the most recent N messages.
 */
export function getContextMessages(messages: Message[]): Message[] {
  if (messages.length <= ONGOING_CHAT_MAX_CONTEXT) return messages;
  return messages.slice(-ONGOING_CHAT_MAX_CONTEXT);
}

/**
 * Summarize older messages into a compressed summary.
 * Merges with existing summary if present.
 */
export async function summarizeConversation(
  existingSummary: string,
  messagesToSummarize: Message[]
): Promise<string> {
  const systemPrompt = `You are a conversation summarizer. You will receive a previous summary (if any) and a block of conversation messages between a Japanese language student and their AI conversation partner. Produce a concise updated summary that captures:
- Key facts learned about the student (name, job, hobbies, family, etc.)
- Topics discussed and ongoing conversation threads
- The general tone and relationship dynamic
- Any important details the AI friend should remember

Return ONLY the summary text, no headers or formatting. Keep it under 500 words. Write in English for clarity.`;

  const transcript = messagesToSummarize
    .map((m) => `[${m.role === "user" ? "Student" : "AI Friend"}]: ${m.content}`)
    .join("\n");

  const userMessage = existingSummary
    ? `PREVIOUS SUMMARY:\n${existingSummary}\n\nNEW MESSAGES TO INCORPORATE:\n${transcript}`
    : `MESSAGES TO SUMMARIZE:\n${transcript}`;

  return callTaskSingleTurn(
    "chat",
    systemPrompt,
    [{ id: "summarize-chat-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 1024,
      requestKind: "summary",
      subject: "the conversation summary",
      emptyAnthropicError: "Failed to generate summary",
    }
  );
}

export async function summarizeSenseiConversation(
  existingSummary: string,
  messagesToSummarize: Message[],
  targetLocale: AppLocale = "en"
): Promise<string> {
  const targetLanguage = getTranslationTargetLanguage(targetLocale);
  const systemPrompt = `You summarize a persistent Japanese-learning teacher chat. You will receive the previous summary and a block of messages between the student and Sensei. Produce a concise updated summary that preserves:
- the student's current goals and recurring questions
- useful facts about the student's level, struggles, and preferences
- any study plans, explanations, or follow-up topics Sensei should remember
- important context from the current app views that came up in the discussion

Return ONLY the summary text, no headers or markdown. Keep it under 500 words and write it in natural ${targetLanguage}.`;

  const transcript = messagesToSummarize
    .map((message) => `[${message.role === "user" ? "Student" : "Sensei"}]: ${message.content}`)
    .join("\n");

  const userMessage = existingSummary
    ? `PREVIOUS SUMMARY:\n${existingSummary}\n\nNEW MESSAGES TO INCORPORATE:\n${transcript}`
    : `MESSAGES TO SUMMARIZE:\n${transcript}`;

  return callTaskSingleTurn(
    "sensei",
    systemPrompt,
    [{ id: "summarize-sensei-request", role: "user", content: userMessage, timestamp: "" }],
    {
      maxTokens: 1024,
      requestKind: "summary",
      subject: "the Sensei summary",
      emptyAnthropicError: "Failed to generate Sensei summary",
    }
  );
}
