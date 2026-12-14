import { getAppLocale } from "@/services/app-config";
import { emitDataChanged } from "@/services/app-events";
import { extractJsonObject, parseLooseJsonObject } from "@/services/json-utils";
import {
  getContextMessages,
  resolveTaskTarget,
  sendMessage,
  sendMessageWithTools,
  sendStructuredMessage,
  shouldUseToolCalling,
  summarizeSenseiConversation,
  type JsonSchemaRequest,
} from "@/services/claude";
import { getActiveStudyPlan } from "@/services/study-plan";
import { hydrateQuizReadingsOffline } from "@/services/quiz-readings";
import { isTauriRuntime } from "@/services/secrets";
import { SENSEI_TOOLS } from "@/services/tools";
import {
  deleteSenseiThread,
  getQuizzes,
  getSenseiAccountSummaryData,
  getSenseiThread,
  getSenseiThreads,
  getUserProfile,
  saveQuiz,
  saveSenseiThread,
  type SenseiAccountSummaryData,
} from "@/services/storage";
import {
  MAX_QUIZ_OPTIONS,
  MIN_QUIZ_OPTIONS,
  findCrossQuizDuplicateErrors,
  findIntraQuizDuplicateErrors,
  hasDanglingBlankAfterFinishedSentence,
  hasQuizBlank,
  normalizeQuizComparisonText,
  normalizeQuizOptionKey,
  stripQuizBlanks,
} from "@/lib/quiz-quality";
import {
  detectRequestedJlptLevel,
  evaluateQuizJlptLevelCoverage,
  getRecommendedGrammarHintForLevel,
} from "@/lib/jlpt-grammar";
import type {
  AppLocale,
  Message,
  Quiz,
  QuizQuestion,
  SenseiRequestContext,
  SenseiThread,
  SenseiViewContext,
  UserProfile,
} from "@/types";

const SENSEI_ACTIVE_THREAD_KEY = "tama_sensei_active_thread_id";
const SENSEI_SUMMARIZE_THRESHOLD = 32;
const SENSEI_KEEP_AFTER_SUMMARIZE = 12;
const MIN_SENSEI_QUIZ_QUESTIONS = 5;
const MAX_SENSEI_QUIZ_QUESTIONS = 7;

type SenseiResponseLanguage = "English" | "Spanish" | "Japanese";

const JAPANESE_CHAR_REGEX = /[\u3040-\u30ff\u3400-\u9fff]/gu;
const LATIN_LETTER_REGEX = /[A-Za-z\u00c0-\u024f]/gu;
const SPANISH_SIGNAL_REGEX =
  /[¿¡áéíóúñü]|\b(?:hola|gracias|por favor|puedo|puedes|quiero|quieres|necesito|explica|explicar|ayuda|como|cómo|que|qué|estoy|estás|tengo|para|porque|por qué|donde|dónde|esto|esta|este|responde|idioma|habla|dime|tambien|también)\b/giu;
const SENSEI_TOOL_REQUEST_REGEX =
  /\b(create|save|add|make|generate|setup|set up|mark|complete|completed|finish|finished|done|check off|uncheck|undo|crear|guardar|agregar|añadir|hacer|generar|marcar|completar|completado|termin[eé]|terminado|hecho)\b/iu;
const SENSEI_SCENARIO_TARGET_REGEX = /\b(custom scenario|scenario|escenario)\b/iu;
const SENSEI_PERSONA_TARGET_REGEX =
  /\b(persona|friend|chat buddy|ongoing chat|persistent chat|companion|personaje)\b/iu;
const SENSEI_FLASHCARD_TARGET_REGEX =
  /\b(flashcard|flashcards|srs|spaced repetition|vocab card|vocabulary card|tarjeta de vocabulario|tarjetas de vocabulario)\b/iu;
const SENSEI_STUDY_PLAN_TARGET_REGEX =
  /\b(study plan|today'?s plan|plan item|plan task|task|step|daily plan|plan de hoy|plan diario|tarea|paso)\b/iu;
const SENSEI_QUIZ_REQUEST_REGEX =
  /\b(quiz|practice drill|drill|multiple choice|multiple-choice|fill in the blank|fill-in-the-blank|dropdown|test me|quiz me|cuestionario)\b/iu;
const SENSEI_TOOL_FOLLOW_UP_REGEX =
  /\b(again|retry|try again|please try again|go ahead|do it|please do|yes|yeah|yep|sure|ok|okay|otra vez|intenta de nuevo|hazlo|si|sí|dale|otro|otra|another one|one more|also|too)\b/iu;

function getQuizActionLabel(locale: AppLocale): string {
  return locale === "es" ? "Abrir quiz" : "Open quiz";
}

function getQuizReadyMessage(locale: AppLocale): string {
  return locale === "es"
    ? "Preparé un quiz para ti. Ábrelo cuando quieras."
    : "I put together a quiz for you. Open it when you're ready.";
}

function getLocaleFallbackLanguage(locale: AppLocale): "English" | "Spanish" {
  return locale === "es" ? "Spanish" : "English";
}

function detectMessageLanguage(text: string): SenseiResponseLanguage | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  const japaneseChars = trimmed.match(JAPANESE_CHAR_REGEX)?.length ?? 0;
  const latinLetters = trimmed.match(LATIN_LETTER_REGEX)?.length ?? 0;
  const spanishSignals = trimmed.match(SPANISH_SIGNAL_REGEX)?.length ?? 0;

  if (japaneseChars > 0 && (latinLetters === 0 || japaneseChars >= latinLetters)) {
    return "Japanese";
  }

  if (spanishSignals > 0) {
    return "Spanish";
  }

  if (latinLetters > 0) {
    return "English";
  }

  return null;
}

function detectPreferredSenseiLanguage(messages: Message[], locale: AppLocale): SenseiResponseLanguage {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "user") {
      continue;
    }

    const detected = detectMessageLanguage(message.content);
    if (detected) {
      return detected;
    }
  }

  return getLocaleFallbackLanguage(locale);
}

function formatViewContext(view: SenseiViewContext): string {
  return JSON.stringify(view, null, 2);
}

function formatSenseiMessageForModel(message: Message): Message {
  if (message.role === "assistant" && message.action?.type === "open_quiz") {
    const quizLinkSummary = `[Assistant linked quiz: ${message.action.title ?? message.action.label}]`;
    return {
      ...message,
      content: message.content ? `${message.content}\n\n${quizLinkSummary}` : quizLinkSummary,
    };
  }

  if (message.role === "user") {
    return {
      ...message,
      content: `[User message timestamp: ${message.timestamp}]\n${message.content}`,
    };
  }

  return message;
}

function getCurrentDateTimeBlock(locale: AppLocale): string {
  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const localeCode = locale === "es" ? "es-MX" : "en-US";
  const localDateTime = new Intl.DateTimeFormat(localeCode, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZone,
    timeZoneName: "short",
  }).format(now);

  return JSON.stringify(
    {
      iso: now.toISOString(),
      local: localDateTime,
      timeZone,
    },
    null,
    2
  );
}

function buildAccountSummary(bundle: {
  profile: UserProfile;
  summaryData: SenseiAccountSummaryData;
  activeStudyPlan?: Awaited<ReturnType<typeof getActiveStudyPlan>>;
}): string {
  const recentQuizzes = bundle.summaryData.recentQuizzes.map((quiz) => ({
    title: isPlaceholderQuizText(quiz.title) ? "(untitled quiz)" : quiz.title,
    sourcePrompt: quiz.sourcePrompt,
    questionCount: quiz.questions.length,
    latestAttempt: quiz.latestAttempt
      ? {
          correctCount: quiz.latestAttempt.correctCount,
          totalCount: quiz.latestAttempt.totalCount,
          completedAt: quiz.latestAttempt.completedAt,
        }
      : null,
  }));

  return JSON.stringify(
    {
      profile: {
        jlptLevel: bundle.profile.jlpt_level,
        estimatedLevel: bundle.profile.estimated_level,
        responseLength: bundle.profile.response_length,
        name: bundle.profile.name ?? null,
        aboutYou: bundle.profile.aboutYou ?? null,
        interests: bundle.profile.interests,
        recentStruggles: bundle.profile.recent_struggles,
        topicsCovered: bundle.profile.topics_covered,
        totalSessions: bundle.profile.total_sessions,
      },
      stats: bundle.summaryData.stats,
      recentSessions: bundle.summaryData.recentSessions,
      activeChats: bundle.summaryData.activeChats,
      customScenarios: bundle.summaryData.customScenarios,
      recentQuizzes,
      activeStudyPlan: bundle.activeStudyPlan
        ? {
            date: bundle.activeStudyPlan.date,
            focusSummary: bundle.activeStudyPlan.focusSummary,
            reasoningSummary: bundle.activeStudyPlan.reasoningSummary,
            tasks: bundle.activeStudyPlan.tasks.map((task) => ({
              id: task.id,
              kind: task.kind,
              title: task.title,
              description: task.description,
              completed: Boolean(task.completedAt),
              completedAt: task.completedAt ?? null,
            })),
          }
        : null,
    },
    null,
    2
  );
}

function buildSenseiPrompt(
  context: SenseiRequestContext,
  thread: SenseiThread,
  accountSummary: string,
  toolsEnabled: boolean
): string {
  const preferredLanguage = detectPreferredSenseiLanguage(thread.messages, context.locale);
  const fallbackLanguage = getLocaleFallbackLanguage(context.locale);
  const summaryBlock = thread.summary
    ? `\n\nSENSEI MEMORY SUMMARY:\n${thread.summary}`
    : "";

  return `You are Tama acting as Sensei, a persistent Japanese teacher inside a desktop learning app.

Your job:
- answer questions about the student's current view and their study history
- explain the student's active daily study plan when one is available
- explain Japanese clearly, concretely, and briefly
- help the student connect current work to prior sessions, flashcards, and patterns
- when a study plan is present, help the student understand why those tasks were chosen and how to do them
- stay grounded in the provided app context instead of inventing UI state

Rules:
1. Reply in the same language as the student's latest message unless the student clearly asks you to switch languages.
2. For the current turn, the best detected reply language is ${preferredLanguage}. If the latest message is ambiguous, fall back to ${fallbackLanguage}.
3. If the student mixes languages, answer in the language used for the actual question or request. Do not switch languages just because they mention a Japanese word or quote an example.
4. Be concise and practical. Prefer short explanations with examples over long lectures.
5. You may reference the student's saved learning history and the current app view.
6. Do not claim to have performed actions or changed data in the app unless a tool result confirms it.
7. If tools are available for this turn, you can create app content only by using the provided tools. Never pretend you created something unless the tool result confirms it.
8. Create scenarios, personas, flashcards, or update study plan task status only when the student clearly asks, and only when tools are enabled for this turn.
9. If required details are missing, ask a short follow-up question before using a tool.
10. If the current view context is limited, say that plainly and answer from the account summary plus the student's question.
11. When useful, include Japanese examples and short breakdowns, but keep the surrounding explanation in the student's chosen language unless they ask otherwise.
12. If the student asks for a quiz, practice exercise, or drill, answer naturally and assume the app may create a separate quiz experience for them. Do not embed a full quiz payload in your reply.
13. Gratitude, acknowledgements, reactions, or short follow-ups like "thanks", "good stuff", or "I get it" should always get a short normal reply.

${toolsEnabled
    ? `TOOLS:
- create_custom_scenario: save a new custom practice scenario
- create_ongoing_chat_persona: save a new persistent chat persona
- create_flashcard: save a flashcard in the student's SRS deck
- update_study_plan_task_status: mark a task in today's study plan as done or not done

After a successful tool call, briefly tell the student what you created. If the tool reports an existing matching item, tell the student instead of claiming a new one was created.`
    : `No creation tools are enabled for this turn. Answer in chat only and do not claim to save or create app content.`}
${summaryBlock}

CURRENT DATE/TIME:
${getCurrentDateTimeBlock(context.locale)}

ACCOUNT SUMMARY:
${accountSummary}

CURRENT VIEW CONTEXT:
${formatViewContext(context.view)}`;
}

function senseiViewImpliesToolTarget(view: SenseiViewContext): {
  scenario: boolean;
  persona: boolean;
  flashcard: boolean;
  studyPlan: boolean;
} {
  switch (view.screen) {
    case "scenario-select":
    case "conversation":
      return { scenario: true, persona: false, flashcard: false, studyPlan: false };
    case "ongoing-chat":
    case "ongoing-chats":
      return { scenario: false, persona: true, flashcard: false, studyPlan: false };
    case "flashcards":
      return { scenario: false, persona: false, flashcard: true, studyPlan: false };
    case "home":
      return { scenario: false, persona: false, flashcard: false, studyPlan: true };
    default:
      return { scenario: false, persona: false, flashcard: false, studyPlan: false };
  }
}

function shouldEnableSenseiTools(
  text: string,
  view: SenseiViewContext,
  recentMessages: Message[]
): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }

  const recentUserText = recentMessages
    .filter((message) => message.role === "user")
    .map((message) => message.content.trim())
    .filter(Boolean)
    .join("\n");
  const currentHasActionVerb = SENSEI_TOOL_REQUEST_REGEX.test(trimmed);
  const recentHasActionVerb = SENSEI_TOOL_REQUEST_REGEX.test(recentUserText);
  const currentIsFollowUp = SENSEI_TOOL_FOLLOW_UP_REGEX.test(trimmed);

  if (!currentHasActionVerb && !(currentIsFollowUp && recentHasActionVerb)) {
    return false;
  }

  const targetText = `${recentUserText}\n${trimmed}`;
  const impliedTargets = senseiViewImpliesToolTarget(view);

  return (
    SENSEI_SCENARIO_TARGET_REGEX.test(targetText) ||
    SENSEI_PERSONA_TARGET_REGEX.test(targetText) ||
    SENSEI_FLASHCARD_TARGET_REGEX.test(targetText) ||
    SENSEI_STUDY_PLAN_TARGET_REGEX.test(targetText) ||
    (impliedTargets.scenario && currentHasActionVerb) ||
    (impliedTargets.persona && currentHasActionVerb) ||
    (impliedTargets.flashcard && currentHasActionVerb) ||
    (impliedTargets.studyPlan && currentHasActionVerb)
  );
}

function shouldCreateSenseiQuiz(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }

  return SENSEI_QUIZ_REQUEST_REGEX.test(trimmed);
}

export const SENSEI_QUIZ_RESPONSE_SCHEMA: JsonSchemaRequest = {
  name: "tama_sensei_quiz",
  schema: {
    type: "object",
    properties: {
      reply: { type: "string" },
      quiz: {
        type: "object",
        properties: {
          title: { type: "string" },
          titleReading: { type: "string" },
          instructions: { type: "string" },
          instructionsReading: { type: "string" },
          questions: {
            type: "array",
            minItems: MIN_SENSEI_QUIZ_QUESTIONS,
            maxItems: MAX_SENSEI_QUIZ_QUESTIONS,
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                type: { type: "string", enum: ["multiple_choice", "fill_blank", "dropdown"] },
                prompt: { type: "string" },
                promptReading: { type: "string" },
                options: { type: "array", items: { type: "string" } },
                optionReadings: { type: "array", items: { type: "string" } },
                correctAnswer: { type: "string" },
                correctAnswerReading: { type: "string" },
                explanation: { type: "string" },
                explanationReading: { type: "string" },
              },
              required: [
                "id",
                "type",
                "prompt",
                "promptReading",
                "options",
                "optionReadings",
                "correctAnswer",
                "correctAnswerReading",
                "explanation",
                "explanationReading",
              ],
              additionalProperties: false,
            },
          },
        },
        required: ["title", "titleReading", "instructions", "instructionsReading", "questions"],
        additionalProperties: false,
      },
    },
    required: ["reply", "quiz"],
    additionalProperties: false,
  },
};

function normalizeQuizOption(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }

  if (!value || typeof value !== "object") {
    return null;
  }

  const optionRecord = value as Record<string, unknown>;
  const candidateKeys = ["text", "label", "value", "option", "answer", "content"];
  for (const key of candidateKeys) {
    const candidate = optionRecord[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

function resolveQuizAnswerReference(value: unknown, options?: string[]): string {
  if (typeof value === "number" && Number.isInteger(value) && options && options.length > 0) {
    if (value >= 0 && value < options.length) {
      return options[value];
    }
    if (value >= 1 && value <= options.length) {
      return options[value - 1];
    }
  }

  if (typeof value !== "string") {
    return "";
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return "";
  }

  if (!options || options.length === 0) {
    return trimmed;
  }

  const directMatch = options.find((option) => option === trimmed);
  if (directMatch) {
    return directMatch;
  }

  const letterMatch = trimmed.match(/^(?:option|choice|answer)?\s*([A-Z])$/i);
  if (letterMatch?.[1]) {
    const index = letterMatch[1].toUpperCase().charCodeAt(0) - 65;
    if (index >= 0 && index < options.length) {
      return options[index];
    }
  }

  const numberMatch = trimmed.match(/^(?:option|choice|answer)?\s*(\d+)$/i);
  if (numberMatch?.[1]) {
    const parsed = Number.parseInt(numberMatch[1], 10);
    if (!Number.isNaN(parsed)) {
      if (parsed >= 1 && parsed <= options.length) {
        return options[parsed - 1];
      }
      if (parsed >= 0 && parsed < options.length) {
        return options[parsed];
      }
    }
  }

  return trimmed;
}

const QUIZ_EXPLICIT_QUESTION_REGEX =
  /[？?]|どれですか|どちらですか|何ですか|なんですか|どう言いますか|どういいますか|正しい(?:文|表現|意味|読み方|答え)|選んでください|えらんでください/u;

function isExplicitQuizQuestion(prompt: string): boolean {
  return QUIZ_EXPLICIT_QUESTION_REGEX.test(prompt);
}

const PLACEHOLDER_EXACT_NORMALIZED = new Set([
  "なにかをしました",
  "何かをしました",
  "なにかをする",
  "何かをする",
  "なにか",
  "何か",
  "てすと",
  "さんぷる",
  "もんだいぶん",
  "せんたくし",
  "こたえ",
  "choicea",
  "choiceb",
  "choicec",
  "choiced",
  "optiona",
  "optionb",
  "optionc",
  "optiond",
  "option1",
  "option2",
  "option3",
  "option4",
  "placeholder",
  "sample",
  "tbd",
  "todo",
  "xxx",
  "n/a",
  "none",
]);

const PLACEHOLDER_REGEX =
  /^(?:choice\s*[a-d1-4]|option\s*[a-d1-4]|answer\s*[a-d1-4]|placeholder|tbd|todo|x{3,}|\.{3,}|…+|ー+|－+|_+)$/i;

export function isPlaceholderQuizText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_REGEX.test(trimmed)) return true;
  const normalized = normalizeQuizComparisonText(trimmed).replace(/[。．.！!？?、,「」『』()（）]/g, "");
  if (!normalized) return true;
  return PLACEHOLDER_EXACT_NORMALIZED.has(normalized);
}

function parseQuizQuestion(
  value: unknown,
  index: number
): { question: QuizQuestion | null; errors: string[] } {
  const label = `Question #${index + 1}`;
  if (!value || typeof value !== "object") {
    return { question: null, errors: [`${label} must be an object`] };
  }

  const question = value as Record<string, unknown>;
  const rawOptionsSource = Array.isArray(question.options)
    ? question.options
    : Array.isArray(question.choices)
      ? question.choices
      : Array.isArray(question.answers)
        ? question.answers
      : undefined;
  const options = rawOptionsSource
    ?.map((option) => normalizeQuizOption(option))
    .filter((option): option is string => Boolean(option));
  const rawOptionReadingsSource = Array.isArray(question.optionReadings)
    ? question.optionReadings
    : Array.isArray(question.option_readings)
      ? question.option_readings
      : undefined;
  const optionReadings = rawOptionReadingsSource
    ?.map((option) => typeof option === "string" ? option.trim() : "");
  const rawType = typeof question.type === "string" ? question.type.trim().toLowerCase() : "";
  const type =
    rawType === "multiple_choice" ||
    rawType === "multiple-choice" ||
    rawType === "multiple choice" ||
    rawType === "mcq"
      ? "multiple_choice"
      : rawType === "fill_blank" || rawType === "fill-blank" || rawType === "fill blank"
        ? "fill_blank"
        : rawType === "dropdown" || rawType === "select"
          ? "dropdown"
          : options && options.length > 0
            ? "multiple_choice"
            : "fill_blank";

  const id = typeof question.id === "string" && question.id.trim()
    ? question.id.trim()
    : `q${index + 1}`;
  const prompt =
    typeof question.prompt === "string"
      ? question.prompt.trim()
      : typeof question.question === "string"
        ? question.question.trim()
        : typeof question.text === "string"
          ? question.text.trim()
        : "";
  const promptReading =
    typeof question.promptReading === "string"
      ? question.promptReading.trim()
      : typeof question.prompt_reading === "string"
        ? question.prompt_reading.trim()
        : "";
  const correctAnswer =
    resolveQuizAnswerReference(
      question.correctAnswer ??
        question.correct_answer ??
        question.answer ??
        question.solution ??
        question.correctOption ??
        question.correct_option ??
        question.correctChoice ??
        question.correct_choice ??
        question.correctAnswerIndex ??
        question.correct_answer_index ??
        question.answerIndex ??
        question.answer_index ??
        question.correctOptionIndex ??
        question.correct_option_index,
      options
    );
  const correctAnswerReading =
    typeof question.correctAnswerReading === "string"
      ? question.correctAnswerReading.trim()
      : typeof question.correct_answer_reading === "string"
        ? question.correct_answer_reading.trim()
        : "";
  const explanation =
    typeof question.explanation === "string"
      ? question.explanation.trim()
      : typeof question.reasoning === "string"
        ? question.reasoning.trim()
        : "";
  const explanationReading =
    typeof question.explanationReading === "string"
      ? question.explanationReading.trim()
      : typeof question.explanation_reading === "string"
        ? question.explanation_reading.trim()
        : "";

  const errors: string[] = [];

  if (!prompt) {
    errors.push(`${label} is missing prompt`);
  } else if (isPlaceholderQuizText(prompt)) {
    errors.push(`${label} prompt uses generic placeholder text "${prompt}"`);
  }
  if (!correctAnswer) {
    errors.push(`${label} is missing correctAnswer`);
  } else if (isPlaceholderQuizText(correctAnswer)) {
    errors.push(`${label} correctAnswer uses generic placeholder text "${correctAnswer}"`);
  }
  if (!explanation) {
    errors.push(`${label} is missing explanation`);
  }

  let normalizedOptions: string[] | undefined;
  let hasDuplicateOptions = false;
  if (type !== "fill_blank" && options) {
    const seenOptionKeys = new Set<string>();
    normalizedOptions = [];
    for (const opt of options) {
      const key = normalizeQuizOptionKey(opt);
      if (seenOptionKeys.has(key)) {
        hasDuplicateOptions = true;
      } else {
        seenOptionKeys.add(key);
        normalizedOptions.push(opt);
      }
    }
  }

  if (type === "multiple_choice" || type === "dropdown") {
    if (!normalizedOptions || normalizedOptions.length < MIN_QUIZ_OPTIONS) {
      errors.push(`${label} must have at least ${MIN_QUIZ_OPTIONS} distinct options`);
    } else if (normalizedOptions.length > MAX_QUIZ_OPTIONS) {
      errors.push(`${label} must have at most ${MAX_QUIZ_OPTIONS} distinct options`);
    }
    if (hasDuplicateOptions) {
      errors.push(`${label} contains duplicate options`);
    }
    if (normalizedOptions) {
      const placeholderOption = normalizedOptions.find((opt) => isPlaceholderQuizText(opt));
      if (placeholderOption) {
        errors.push(`${label} contains placeholder option "${placeholderOption}"`);
      }
      if (prompt) {
        const promptNorm = normalizeQuizOptionKey(prompt);
        const echoedOption = normalizedOptions.find(
          (opt) => normalizeQuizOptionKey(opt) === promptNorm
        );
        if (echoedOption) {
          errors.push(`${label} contains an option identical to the prompt`);
        }
      }
      if (correctAnswer && !normalizedOptions.includes(correctAnswer)) {
        errors.push(`${label} correctAnswer "${correctAnswer}" is not in options`);
      }
    }
  }

  if (prompt) {
    const promptHasBlank = hasQuizBlank(prompt);
    if (promptHasBlank && hasDanglingBlankAfterFinishedSentence(prompt)) {
      errors.push(
        `${label} has a dangling blank after a finished sentence; place the blank inside a sentence clause`
      );
    }
    if (type === "fill_blank" || type === "dropdown") {
      if (!promptHasBlank) {
        errors.push(`${label} prompt must include a clear blank placeholder (e.g. （\u3000） or ___)`);
      }
    } else if (!promptHasBlank && !isExplicitQuizQuestion(prompt)) {
      errors.push(
        `${label} prompt has no blank (e.g. （\u3000） or ___) and does not ask an explicit question`
      );
    }

    if (correctAnswer) {
      const promptWithoutBlanks = normalizeQuizComparisonText(stripQuizBlanks(prompt));
      const normalizedAnswer = normalizeQuizComparisonText(correctAnswer);
      const normalizedAnswerReading = normalizeQuizComparisonText(correctAnswerReading);

      if (
        normalizedAnswer.length >= 2 &&
        promptWithoutBlanks.includes(normalizedAnswer)
      ) {
        errors.push(`${label} leaks correctAnswer "${correctAnswer}" verbatim inside prompt`);
      } else if (
        normalizedAnswer.length === 1 &&
        !promptHasBlank &&
        promptWithoutBlanks.includes(normalizedAnswer)
      ) {
        errors.push(`${label} leaks correctAnswer "${correctAnswer}" verbatim inside prompt`);
      } else if (
        normalizedAnswerReading.length >= 3 &&
        promptWithoutBlanks.includes(normalizedAnswerReading)
      ) {
        errors.push(
          `${label} leaks correctAnswer reading "${correctAnswerReading}" inside prompt`
        );
      }
    }
  }

  if (errors.length > 0) {
    return { question: null, errors };
  }

  return {
    question: {
      id,
      prompt,
      promptReading: promptReading || undefined,
      type,
      options: normalizedOptions,
      optionReadings:
        optionReadings && normalizedOptions && optionReadings.length === normalizedOptions.length
          ? optionReadings
          : undefined,
      correctAnswer,
      correctAnswerReading: correctAnswerReading || undefined,
      explanation,
      explanationReading: explanationReading || undefined,
    },
    errors: [],
  };
}

export interface ParsedSenseiQuiz {
  introMessage: string;
  title: string;
  titleReading?: string;
  instructions: string;
  instructionsReading?: string;
  questions: QuizQuestion[];
}

export interface ValidateSenseiQuizOptions {
  recentPrompts?: readonly string[];
  targetLevel?: import("@/types").JLPTLevel | null;
}

export function validateGeneratedSenseiQuiz(
  raw: string,
  options?: ValidateSenseiQuizOptions
): {
  parsed: ParsedSenseiQuiz | null;
  errors: string[];
} {
  const extracted = extractJsonObject(raw);
  const parsed = parseLooseJsonObject(extracted);
  if (!parsed) {
    return { parsed: null, errors: ["Response is not valid JSON"] };
  }

  const quizRecord =
    parsed.quiz && typeof parsed.quiz === "object"
      ? (parsed.quiz as Record<string, unknown>)
      : parsed;
  const title =
    typeof quizRecord.title === "string"
      ? quizRecord.title.trim()
      : typeof quizRecord.name === "string"
        ? quizRecord.name.trim()
        : "";
  const titleReading =
    typeof quizRecord.titleReading === "string"
      ? quizRecord.titleReading.trim()
      : typeof quizRecord.title_reading === "string"
        ? quizRecord.title_reading.trim()
        : "";
  const instructions =
    typeof quizRecord.instructions === "string"
      ? quizRecord.instructions.trim()
      : typeof quizRecord.description === "string"
        ? quizRecord.description.trim()
        : "";
  const instructionsReading =
    typeof quizRecord.instructionsReading === "string"
      ? quizRecord.instructionsReading.trim()
      : typeof quizRecord.instructions_reading === "string"
        ? quizRecord.instructions_reading.trim()
        : "";
  const introMessage =
    typeof parsed.reply === "string"
      ? parsed.reply.trim()
      : typeof parsed.introMessage === "string"
        ? parsed.introMessage.trim()
        : "";
  const rawQuestions = Array.isArray(quizRecord.questions)
    ? quizRecord.questions
    : Array.isArray(quizRecord.items)
      ? quizRecord.items
      : Array.isArray(quizRecord.quizQuestions)
        ? quizRecord.quizQuestions
        : Array.isArray(quizRecord.quiz_questions)
          ? quizRecord.quiz_questions
          : null;

  const errors: string[] = [];
  if (!title) {
    errors.push("Missing quiz.title");
  } else if (isPlaceholderQuizText(title)) {
    errors.push(`quiz.title uses generic placeholder text "${title}"`);
  }
  if (!instructions) {
    errors.push("Missing quiz.instructions");
  } else if (isPlaceholderQuizText(instructions)) {
    errors.push(`quiz.instructions uses generic placeholder text "${instructions}"`);
  }
  if (!rawQuestions || rawQuestions.length === 0) {
    errors.push("Missing quiz.questions array");
    return { parsed: null, errors };
  }

  const questions: QuizQuestion[] = [];
  rawQuestions.forEach((question, index) => {
    const result = parseQuizQuestion(question, index);
    if (result.question) {
      questions.push(result.question);
    } else {
      errors.push(...result.errors);
    }
  });

  const cappedQuestions = questions.slice(0, MAX_SENSEI_QUIZ_QUESTIONS);
  if (cappedQuestions.length < MIN_SENSEI_QUIZ_QUESTIONS) {
    errors.push(
      `Only ${cappedQuestions.length} valid question(s); need at least ${MIN_SENSEI_QUIZ_QUESTIONS}`
    );
  }

  const promptList = cappedQuestions.map((q) => q.prompt);
  errors.push(...findIntraQuizDuplicateErrors(promptList));
  if (options?.recentPrompts && options.recentPrompts.length > 0) {
    errors.push(...findCrossQuizDuplicateErrors(promptList, options.recentPrompts));
  }

  if (options?.targetLevel === "N4" || options?.targetLevel === "N3") {
    const coverage = evaluateQuizJlptLevelCoverage(cappedQuestions, options.targetLevel);
    if (!coverage.meetsMinimumCoverage) {
      errors.push(
        `Quiz targets ${options.targetLevel}, but only ${coverage.matchedQuestionCount}/${coverage.totalQuestions} question(s) test ${options.targetLevel} grammar (need at least ${coverage.recommendedMinimum}; avoid N5-only past-tense drills)`
      );
    }
  }

  if (errors.length > 0) {
    return { parsed: null, errors };
  }

  return {
    parsed: {
      introMessage,
      title,
      titleReading: titleReading || undefined,
      instructions,
      instructionsReading: instructionsReading || undefined,
      questions: cappedQuestions,
    },
    errors: [],
  };
}

export function parseGeneratedSenseiQuiz(raw: string): ParsedSenseiQuiz | null {
  return validateGeneratedSenseiQuiz(raw).parsed;
}

function buildSenseiQuizPrompt(
  context: SenseiRequestContext,
  thread: SenseiThread,
  accountSummary: string,
  recentPrompts: readonly string[] = [],
  targetLevel: import("@/types").JLPTLevel | null = null
): string {
  const preferredLanguage = detectPreferredSenseiLanguage(thread.messages, context.locale);
  const fallbackLanguage = getLocaleFallbackLanguage(context.locale);
  const summaryBlock = thread.summary
    ? `\n\nSENSEI MEMORY SUMMARY:\n${thread.summary}`
    : "";
  const recentPromptsBlock =
    recentPrompts.length > 0
      ? `\n\nRECENT QUIZ QUESTIONS (DO NOT REPEAT OR PARAPHRASE THESE):\n${recentPrompts
          .slice(0, 20)
          .map((p) => `- ${p}`)
          .join("\n")}`
      : "";
  const levelHint = targetLevel ? getRecommendedGrammarHintForLevel(targetLevel) : null;
  const levelHintBlock = levelHint ? `\n- ${levelHint}` : "";

  return `You are Tama generating a standalone Japanese learning quiz for a desktop app.

Return ONLY valid JSON with no markdown fences and no extra commentary.

Output schema:
{
  "reply": "short intro text shown in chat above the quiz link",
  "quiz": {
    "title": "short quiz title",
    "titleReading": "hiragana reading for any Japanese in the title",
    "instructions": "brief instructions",
    "instructionsReading": "hiragana reading for any Japanese in the instructions",
    "questions": [
      {
        "id": "q1",
        "type": "multiple_choice" | "fill_blank" | "dropdown",
        "prompt": "question text",
        "promptReading": "hiragana reading for any Japanese in the prompt",
        "options": ["choice A", "choice B"],
        "optionReadings": ["hiragana reading for option A", "hiragana reading for option B"],
        "correctAnswer": "exact correct answer string",
        "correctAnswerReading": "hiragana reading for any Japanese in the correct answer",
        "explanation": "brief explanation",
        "explanationReading": "hiragana reading for any Japanese in the explanation"
      }
    ]
  }
}

Rules:
- The student's current preferred response language is ${preferredLanguage}. If ambiguous, fall back to ${fallbackLanguage}.
- Create ${MIN_SENSEI_QUIZ_QUESTIONS} to ${MAX_SENSEI_QUIZ_QUESTIONS} questions.
- Focus tightly on the student's request and recent struggles.${levelHintBlock}
- Prefer multiple_choice when possible because it is the easiest format to render and complete.
- Write a clear, descriptive topic title naming the JLPT level or grammar focus (e.g. "N5 助詞と過去形の練習"). NEVER use vague filler titles or options like "なにかをしました", "テスト", or "choice A".
- Every question MUST be unique (do NOT repeat the same sentence stem or copy the example below verbatim).
- Every grammar or vocabulary sentence question (multiple_choice, dropdown, fill_blank) MUST include a clear blank placeholder "（\u3000）" inside the sentence where the missing word, particle, or conjugation belongs.
- NEVER place a dangling blank "（\u3000）" after an already finished sentence ending in "。", NEVER write a completed declarative sentence without a blank, and NEVER put the correctAnswer verbatim inside the prompt.
- Every multiple_choice question MUST have a clear grammatical or time cue so that EXACTLY ONE option is grammatically and semantically correct (for example, do not omit time markers when testing verb tense, and do not offer two valid options such as both "します" and "しています" with "毎日", or both "から" and "なら" for a reason).
- GOOD example (illustrates format ONLY — do NOT copy this sentence into the quiz): {"id":"q1","type":"multiple_choice","prompt":"先週、京都へ（\u3000）。","promptReading":"せんしゅう、きょうとへ（\u3000）。","options":["行きます","行きました","行きません"],"optionReadings":["いきます","いきました","いきません"],"correctAnswer":"行きました","correctAnswerReading":"いきました","explanation":"「先週」があるので過去形「行きました」を使います。","explanationReading":"「せんしゅう」があるのでかこけい「いきました」をつかいます。"}
- BAD examples (NEVER do these): "きのう、えいがをみました。" (no blank, already completed) or "コーヒーをのみたいです、けど、おみずがありません。" with correctAnswer "けど" (no blank and leaks the answer in the prompt).
- Every question MUST have non-empty prompt, correctAnswer, and explanation; multiple_choice and dropdown MUST have 3-4 distinct options where correctAnswer matches one option verbatim.
- Use Japanese only for the quiz content itself.
- Write the title, instructions, prompts, options, correct answers, explanations, and reply in natural Japanese only.
- Do not include English, Spanish, romaji, translations, glosses, or parenthetical explanations anywhere in the quiz content.
- Only include "options" for multiple_choice and dropdown questions.
- Include the titleReading, instructionsReading, promptReading, optionReadings, correctAnswerReading, and explanationReading fields whenever the paired text contains Japanese.
- Every reading field must be written in hiragana for Japanese words, keeping non-Japanese tokens (like "N5", Latin letters, numbers, punctuation) untouched instead of spelling them out phonetically.
- Do not include romaji unless the student explicitly requested it.
- Keep the quiz practical and teach toward one clear pattern or mistake.
- Keep the chat "reply" short, natural, and inviting.
${summaryBlock}${recentPromptsBlock}

CURRENT DATE/TIME:
${getCurrentDateTimeBlock(context.locale)}

ACCOUNT SUMMARY:
${accountSummary}

CURRENT VIEW CONTEXT:
${formatViewContext(context.view)}`;
}

function buildSenseiQuizRepairPrompt(
  context: SenseiRequestContext,
  thread: SenseiThread,
  accountSummary: string,
  recentPrompts: readonly string[] = [],
  targetLevel: import("@/types").JLPTLevel | null = null
): string {
  return `${buildSenseiQuizPrompt(context, thread, accountSummary, recentPrompts, targetLevel)}

Repair the invalid quiz draft based on VALIDATION ERRORS:
- Replace any completed declarative sentence lacking a blank or any dangling blank after "。" with a proper blank "（\u3000）" inside a sentence clause.
- Replace any duplicate or near-duplicate question (within this quiz or from recent quizzes) with a genuinely different sentence.
- Remove any generic placeholder text (e.g. "なにかをしました", "choice A") and any occurrence of correctAnswer (or its reading) from inside prompt.
- Ensure every multiple_choice/dropdown question has 3-4 distinct options and every required field (title, instructions, prompt, options, correctAnswer, explanation) is filled in.
- Convert answer letters or indexes into the exact option string for correctAnswer.
- If options are objects, flatten them into plain strings.
- Return ONLY valid JSON.`;
}

async function loadRecentQuizPrompts(maxQuizzes = 5, maxPrompts = 25): Promise<string[]> {
  try {
    const quizzes = await getQuizzes();
    const prompts: string[] = [];
    for (const quiz of quizzes.slice(0, maxQuizzes)) {
      for (const question of quiz.questions) {
        if (question.prompt?.trim()) {
          prompts.push(question.prompt.trim());
          if (prompts.length >= maxPrompts) {
            return prompts;
          }
        }
      }
    }
    return prompts;
  } catch {
    return [];
  }
}

export async function generateSenseiQuiz(
  request: string,
  context: SenseiRequestContext,
  thread: SenseiThread,
  accountSummary: string
): Promise<Quiz> {
  const recentPrompts = await loadRecentQuizPrompts();
  const targetLevel = detectRequestedJlptLevel(request);
  const systemPrompt = buildSenseiQuizPrompt(
    context,
    thread,
    accountSummary,
    recentPrompts,
    targetLevel
  );
  const userMessage = `Create a standalone quiz for this request:\n${request}`;
  const rawResponse = await sendStructuredMessage(
    [{ id: "sensei-quiz-request", role: "user", content: userMessage, timestamp: new Date().toISOString() }],
    systemPrompt,
    {
      task: "quiz",
      responseSchema: SENSEI_QUIZ_RESPONSE_SCHEMA,
      maxTokens: 2800,
      subject: "the quiz",
    }
  );
  let validation = validateGeneratedSenseiQuiz(rawResponse, { recentPrompts, targetLevel });

  if (!validation.parsed) {
    console.warn("Sensei quiz validation failed; retrying once:", validation.errors.join("; "));

    const repairedRawResponse = await sendStructuredMessage(
      [
        {
          id: "sensei-quiz-repair-request",
          role: "user",
          content:
            `Repair this quiz response into valid JSON for the original request.\n\n` +
            `VALIDATION ERRORS:\n${validation.errors.join("\n")}\n\n` +
            `ORIGINAL REQUEST:\n${request}\n\n` +
            `INVALID QUIZ RESPONSE:\n${rawResponse}`,
          timestamp: new Date().toISOString(),
        },
      ],
      buildSenseiQuizRepairPrompt(context, thread, accountSummary, recentPrompts, targetLevel),
      {
        task: "quiz",
        responseSchema: SENSEI_QUIZ_RESPONSE_SCHEMA,
        maxTokens: 2800,
        subject: "the quiz",
      }
    );
    validation = validateGeneratedSenseiQuiz(repairedRawResponse, { recentPrompts, targetLevel });

    if (!validation.parsed) {
      const reasonSummary = validation.errors.slice(0, 3).join("; ");
      console.warn(
        "Sensei quiz repair failed after retry:",
        validation.errors.join("; ")
      );
      throw new Error(
        `Could not generate a valid quiz after retrying (${reasonSummary || "invalid quiz structure"}). Please try again or configure a stronger Quiz model in Settings.`
      );
    }
  }

  const parsed = validation.parsed;

  const now = new Date().toISOString();
  let quiz: Quiz = {
    id: crypto.randomUUID(),
    title: parsed.title,
    titleReading: parsed.titleReading,
    instructions: parsed.instructions,
    instructionsReading: parsed.instructionsReading,
    createdAt: now,
    updatedAt: now,
    source: "sensei",
    sourcePrompt: request,
    introMessage: parsed.introMessage,
    questions: parsed.questions,
  };

  if (isTauriRuntime()) {
    try {
      quiz = await hydrateQuizReadingsOffline(quiz);
    } catch (readingError) {
      console.warn("Offline Lindera quiz readings skipped:", readingError);
    }
  }

  await saveQuiz(quiz);
  emitDataChanged("quiz-write");
  return quiz;
}

async function ensureSenseiThread(): Promise<SenseiThread> {
  const existingThreads = await getSenseiThreads();
  const activeId = getActiveSenseiThreadId();

  if (activeId) {
    const active = existingThreads.find((thread) => thread.id === activeId);
    if (active) return active;
  }

  if (existingThreads.length > 0) {
    const latest = existingThreads[0];
    setActiveSenseiThreadId(latest.id);
    return latest;
  }

  return createSenseiThread();
}

export function getActiveSenseiThreadId(): string | null {
  return localStorage.getItem(SENSEI_ACTIVE_THREAD_KEY);
}

export function setActiveSenseiThreadId(id: string | null): void {
  if (id) {
    localStorage.setItem(SENSEI_ACTIVE_THREAD_KEY, id);
  } else {
    localStorage.removeItem(SENSEI_ACTIVE_THREAD_KEY);
  }
}

export async function createSenseiThread(): Promise<SenseiThread> {
  const now = new Date().toISOString();
  const created: SenseiThread = {
    id: crypto.randomUUID(),
    messages: [],
    summary: "",
    createdAt: now,
    lastActiveAt: now,
    totalMessages: 0,
  };
  await saveSenseiThread(created);
  setActiveSenseiThreadId(created.id);
  return created;
}

async function maybeCompactSenseiThread(thread: SenseiThread, locale: AppLocale): Promise<SenseiThread> {
  if (thread.messages.length <= SENSEI_SUMMARIZE_THRESHOLD) {
    return thread;
  }

  const messagesToSummarize = thread.messages.slice(0, thread.messages.length - SENSEI_KEEP_AFTER_SUMMARIZE);
  const keptMessages = thread.messages.slice(-SENSEI_KEEP_AFTER_SUMMARIZE);
  const summary = await summarizeSenseiConversation(
    thread.summary,
    messagesToSummarize.map(formatSenseiMessageForModel),
    locale
  );
  const compacted: SenseiThread = {
    ...thread,
    messages: keptMessages,
    summary,
    lastActiveAt: new Date().toISOString(),
  };
  await saveSenseiThread(compacted);
  return compacted;
}

export async function loadSenseiThread(): Promise<SenseiThread> {
  return ensureSenseiThread();
}

export async function listSenseiThreads(): Promise<SenseiThread[]> {
  return getSenseiThreads();
}

export async function selectSenseiThread(threadId: string): Promise<SenseiThread> {
  const thread = await getSenseiThread(threadId);
  if (!thread) {
    throw new Error("Sensei chat not found.");
  }
  setActiveSenseiThreadId(thread.id);
  return thread;
}

export async function removeSenseiThread(threadId: string): Promise<SenseiThread> {
  const deleted = await deleteSenseiThread(threadId);
  if (!deleted) {
    throw new Error("Sensei chat not found.");
  }

  const remainingThreads = await getSenseiThreads();
  const activeId = getActiveSenseiThreadId();
  if (activeId === threadId) {
    if (remainingThreads.length > 0) {
      setActiveSenseiThreadId(remainingThreads[0].id);
      return remainingThreads[0];
    }

    return createSenseiThread();
  }

  if (remainingThreads.length === 0) {
    return createSenseiThread();
  }

  return remainingThreads[0];
}

export async function sendSenseiUserMessage(
  text: string,
  view: SenseiViewContext,
  options?: { onUserMessageSaved?: (thread: SenseiThread) => void }
): Promise<SenseiThread> {
  const trimmed = text.trim();
  if (!trimmed) {
    return ensureSenseiThread();
  }

  const locale = getAppLocale();
  let thread = await ensureSenseiThread();
  thread = await maybeCompactSenseiThread(thread, locale);

  const userMessage: Message = {
    id: crypto.randomUUID(),
    role: "user",
    content: trimmed,
    timestamp: new Date().toISOString(),
  };

  const nextMessages = [...thread.messages, userMessage];
  const pendingThread: SenseiThread = {
    ...thread,
    messages: nextMessages,
    lastActiveAt: userMessage.timestamp,
    totalMessages: thread.totalMessages + 1,
  };

  await saveSenseiThread(pendingThread);
  setActiveSenseiThreadId(pendingThread.id);
  options?.onUserMessageSaved?.(pendingThread);

  const [profile, summaryData, activeStudyPlan] = await Promise.all([
    getUserProfile(),
    getSenseiAccountSummaryData(),
    getActiveStudyPlan(),
  ]);
  const senseiTarget = resolveTaskTarget("sensei");
  const toolsEnabled =
    shouldUseToolCalling(senseiTarget.provider) &&
    shouldEnableSenseiTools(trimmed, view, pendingThread.messages.slice(-6));
  const quizRequested = shouldCreateSenseiQuiz(trimmed);
  const accountSummary = buildAccountSummary({
    profile,
    summaryData,
    activeStudyPlan,
  });

  if (quizRequested) {
    const quiz = await generateSenseiQuiz(trimmed, { locale, view }, pendingThread, accountSummary);
    const assistantMessage: Message = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: quiz.introMessage?.trim() || getQuizReadyMessage(locale),
      timestamp: new Date().toISOString(),
      action: {
        type: "open_quiz",
        quizId: quiz.id,
        label: getQuizActionLabel(locale),
        title: quiz.title,
      },
    };

    const updatedThread: SenseiThread = {
      ...pendingThread,
      messages: [...nextMessages, assistantMessage],
      lastActiveAt: assistantMessage.timestamp,
      totalMessages: pendingThread.totalMessages + 1,
    };

    await saveSenseiThread(updatedThread);
    setActiveSenseiThreadId(updatedThread.id);
    return updatedThread;
  }

  const systemPrompt = buildSenseiPrompt(
    { locale, view },
    pendingThread,
    accountSummary,
    toolsEnabled
  );

  const modelMessages = getContextMessages(nextMessages.map(formatSenseiMessageForModel));
  const response = toolsEnabled
    ? await sendMessageWithTools(modelMessages, systemPrompt, {
        tools: SENSEI_TOOLS,
        trackVocabularyUsage: false,
        task: "sensei",
      })
    : await sendMessage(modelMessages, systemPrompt, { task: "sensei" });
  const assistantMessage: Message = {
    id: crypto.randomUUID(),
    role: "assistant",
    content: response,
    timestamp: new Date().toISOString(),
  };

  const updatedThread: SenseiThread = {
    ...pendingThread,
    messages: [...nextMessages, assistantMessage],
    lastActiveAt: new Date().toISOString(),
    totalMessages: pendingThread.totalMessages + 1,
  };

  await saveSenseiThread(updatedThread);
  setActiveSenseiThreadId(updatedThread.id);
  return updatedThread;
}
