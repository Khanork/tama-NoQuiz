import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n";
import { DEFAULT_ANTHROPIC_MODEL } from "@/services/claude";
import type { LLMProviderType, LLMTask, TaskModelRouting } from "@/types";

interface TaskModelRoutingSectionProps {
  mainProvider: LLMProviderType;
  routing: TaskModelRouting;
  onChangeRouting: (next: TaskModelRouting) => void;
  defaultLocalModel: string;
  defaultOpenRouterModel: string;
  hasAnthropicKey: boolean;
  hasOpenRouterKey: boolean;
  anthropicKeyInput: string;
  onChangeAnthropicKey: (value: string) => void;
  onSaveAnthropicKey: () => void;
  openRouterKeyInput: string;
  onChangeOpenRouterKey: (value: string) => void;
  onSaveOpenRouterKey: () => void;
}

const SELECT_CLASSNAME =
  "border-input bg-background text-foreground ring-offset-background focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full appearance-none rounded-md border px-3 pr-9 text-sm shadow-xs outline-none transition-[color,box-shadow] focus-visible:ring-[3px]";

const TASK_ROWS: Array<{ task: LLMTask; labelKey: "settings.taskRoutingChat" | "settings.taskRoutingFeedback" | "settings.taskRoutingQuiz" | "settings.taskRoutingSensei" }> = [
  { task: "chat", labelKey: "settings.taskRoutingChat" },
  { task: "feedback", labelKey: "settings.taskRoutingFeedback" },
  { task: "quiz", labelKey: "settings.taskRoutingQuiz" },
  { task: "sensei", labelKey: "settings.taskRoutingSensei" },
];

function providerDisplayName(provider: LLMProviderType): string {
  if (provider === "anthropic") return "Anthropic";
  if (provider === "openrouter") return "OpenRouter";
  return "Local";
}

export function TaskModelRoutingSection({
  mainProvider,
  routing,
  onChangeRouting,
  defaultLocalModel,
  defaultOpenRouterModel,
  hasAnthropicKey,
  hasOpenRouterKey,
  anthropicKeyInput,
  onChangeAnthropicKey,
  onSaveAnthropicKey,
  openRouterKeyInput,
  onChangeOpenRouterKey,
  onSaveOpenRouterKey,
}: TaskModelRoutingSectionProps) {
  const { t } = useI18n();
  const [modelDrafts, setModelDrafts] = useState<Partial<Record<LLMTask, string>>>({});
  const [showInlineAnthropicKey, setShowInlineAnthropicKey] = useState(false);
  const [showInlineOpenRouterKey, setShowInlineOpenRouterKey] = useState(false);

  const handleProviderChange = (task: LLMTask, rawValue: string) => {
    const next: TaskModelRouting = { ...routing };
    if (rawValue === "") {
      delete next[task];
      setModelDrafts((prev) => {
        const copy = { ...prev };
        delete copy[task];
        return copy;
      });
    } else {
      const provider = rawValue as LLMProviderType;
      const existing = next[task];
      next[task] =
        existing?.provider === provider && existing.model
          ? { provider, model: existing.model }
          : { provider };
      setModelDrafts((prev) => {
        const copy = { ...prev };
        delete copy[task];
        return copy;
      });
    }
    onChangeRouting(next);
  };

  const commitModelOverride = (task: LLMTask) => {
    const current = routing[task];
    const hasDraft = Object.prototype.hasOwnProperty.call(modelDrafts, task);
    if (!current || !hasDraft) return;
    const draft = (modelDrafts[task] ?? "").trim();

    setModelDrafts((prev) => {
      const copy = { ...prev };
      delete copy[task];
      return copy;
    });

    if ((current.model ?? "") === draft) return;

    const next: TaskModelRouting = {
      ...routing,
      [task]: draft ? { provider: current.provider, model: draft } : { provider: current.provider },
    };
    onChangeRouting(next);
  };

  const defaultModelForProvider = (provider: LLMProviderType): string => {
    if (provider === "anthropic") return DEFAULT_ANTHROPIC_MODEL;
    if (provider === "openrouter") return defaultOpenRouterModel;
    return defaultLocalModel;
  };

  const routedProviders = new Set(
    Object.values(routing)
      .map((entry) => entry?.provider)
      .filter((provider): provider is LLMProviderType => Boolean(provider))
  );
  const needsOpenRouterKey =
    mainProvider !== "openrouter" && routedProviders.has("openrouter") && !hasOpenRouterKey;
  const needsAnthropicKey =
    mainProvider !== "anthropic" && routedProviders.has("anthropic") && !hasAnthropicKey;

  const feedbackProvider = routing.feedback?.provider ?? mainProvider;
  const quizProvider = routing.quiz?.provider ?? mainProvider;
  const feedbackOrQuizUsesLocal = feedbackProvider === "local" || quizProvider === "local";
  const effectiveLocalEvalModel =
    (feedbackProvider === "local" ? routing.feedback?.model : undefined) ||
    (quizProvider === "local" ? routing.quiz?.model : undefined) ||
    defaultLocalModel;

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="space-y-1">
        <p className="text-sm font-medium">{t("settings.taskRouting")}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("settings.taskRoutingDescription")}
        </p>
      </div>

      <div className="space-y-2.5">
        {TASK_ROWS.map(({ task, labelKey }) => {
          const override = routing[task];
          const selectedProvider = override?.provider ?? "";
          const modelValue = modelDrafts[task] ?? override?.model ?? "";

          return (
            <div
              key={task}
              className="grid grid-cols-1 gap-2 rounded-lg border bg-background/60 p-2.5 sm:grid-cols-[150px_170px_1fr] sm:items-center"
            >
              <label
                htmlFor={`task-route-provider-${task}`}
                className="text-sm font-medium text-foreground"
              >
                {t(labelKey)}
              </label>

              <div className="relative">
                <select
                  id={`task-route-provider-${task}`}
                  value={selectedProvider}
                  onChange={(event) => handleProviderChange(task, event.target.value)}
                  className={SELECT_CLASSNAME}
                >
                  <option value="">
                    {t("settings.taskRoutingDefault", {
                      provider: providerDisplayName(mainProvider),
                    })}
                  </option>
                  <option value="local">Local</option>
                  <option value="openrouter">OpenRouter</option>
                  <option value="anthropic">Anthropic</option>
                </select>
                <ChevronDown className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-foreground/80" />
              </div>

              {override ? (
                <Input
                  list={override.provider === "local" ? "local-llm-models" : undefined}
                  placeholder={t("settings.taskRoutingModelPlaceholder", {
                    model: defaultModelForProvider(override.provider),
                  })}
                  value={modelValue}
                  onChange={(event) =>
                    setModelDrafts((prev) => ({ ...prev, [task]: event.target.value }))
                  }
                  onBlur={() => commitModelOverride(task)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.currentTarget.blur();
                    }
                  }}
                />
              ) : (
                <p className="text-xs text-muted-foreground sm:px-1">
                  {defaultModelForProvider(mainProvider)}
                </p>
              )}
            </div>
          );
        })}
      </div>

      {feedbackOrQuizUsesLocal && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
          <p className="text-xs leading-relaxed text-amber-800 dark:text-amber-200">
            {t("settings.taskRoutingLocalSmallModelNotice", {
              model: effectiveLocalEvalModel,
            })}
          </p>
        </div>
      )}

      {needsOpenRouterKey && (
        <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
          <p className="text-xs text-amber-800 dark:text-amber-200">
            {t("settings.taskRoutingMissingKey", { provider: "OpenRouter" })}
          </p>
          <div className="flex gap-2">
            <Input
              type={showInlineOpenRouterKey ? "text" : "password"}
              placeholder="sk-or-..."
              value={openRouterKeyInput}
              onChange={(event) => onChangeOpenRouterKey(event.target.value)}
              onFocus={() => setShowInlineOpenRouterKey(true)}
              onBlur={() => setShowInlineOpenRouterKey(false)}
              className="flex-1"
            />
            <Button onClick={onSaveOpenRouterKey}>{t("common.save")}</Button>
          </div>
        </div>
      )}

      {needsAnthropicKey && (
        <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
          <p className="text-xs text-amber-800 dark:text-amber-200">
            {t("settings.taskRoutingMissingKey", { provider: "Anthropic" })}
          </p>
          <div className="flex gap-2">
            <Input
              type={showInlineAnthropicKey ? "text" : "password"}
              placeholder="sk-ant-..."
              value={anthropicKeyInput}
              onChange={(event) => onChangeAnthropicKey(event.target.value)}
              onFocus={() => setShowInlineAnthropicKey(true)}
              onBlur={() => setShowInlineAnthropicKey(false)}
              className="flex-1"
            />
            <Button onClick={onSaveAnthropicKey}>{t("common.save")}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
