import { getAppLocale } from "@/services/app-config";
import {
  getContextMessages,
  resolveTaskTarget,
  sendMessage,
  sendMessageWithTools,
  shouldUseToolCalling,
  summarizeSenseiConversation,
} from "@/services/claude";
import { getActiveStudyPlan } from "@/services/study-plan";
import { SENSEI_TOOLS } from "@/services/tools";
import {
  deleteAllSenseiThreads,
  deleteSenseiThread,
  getSenseiAccountSummaryData,
  getSenseiThread,
  getSenseiThreads,
  getUserProfile,
  saveSenseiThread,
  type SenseiAccountSummaryData,
} from "@/services/storage";
import type {
  AppLocale,
  Message,
  SenseiRequestContext,
  SenseiThread,
  SenseiViewContext,
  UserProfile,
} from "@/types";

const SENSEI_ACTIVE_THREAD_KEY = "tama_sensei_active_thread_id";
const SENSEI_SUMMARIZE_THRESHOLD = 32;
const SENSEI_KEEP_AFTER_SUMMARIZE = 12;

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
const SENSEI_TOOL_FOLLOW_UP_REGEX =
  /\b(again|retry|try again|please try again|go ahead|do it|please do|yes|yeah|yep|sure|ok|okay|otra vez|intenta de nuevo|hazlo|si|sí|dale|otro|otra|another one|one more|also|too)\b/iu;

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

export function formatSenseiMessageForModel(message: Message): Message {
  if (message.role === "user") {
    return {
      id: message.id,
      role: message.role,
      content: `[User message timestamp: ${message.timestamp}]\n${message.content}`,
      timestamp: message.timestamp,
    };
  }

  // Strip any legacy action metadata (e.g. retired open_quiz buttons) and
  // preserve the plain assistant text cleanly.
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    timestamp: message.timestamp,
  };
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
12. Gratitude, acknowledgements, reactions, or short follow-ups like "thanks", "good stuff", or "I get it" should always get a short normal reply.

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

export async function removeAllSenseiThreads(): Promise<SenseiThread> {
  await deleteAllSenseiThreads();
  setActiveSenseiThreadId(null);
  return createSenseiThread();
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
  const accountSummary = buildAccountSummary({
    profile,
    summaryData,
    activeStudyPlan,
  });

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
