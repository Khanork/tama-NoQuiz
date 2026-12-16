import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import type {
  AccountBundleV1,
  FlashcardReviewSession,
  OngoingChat,
  Scenario,
  ShadowScript,
  SenseiThread,
  Session,
  StudyPlan,
  UserProfile,
  VocabItem,
} from "@/types";
import { formatLocalDate } from "@/services/local-date";

// ── DB singleton ────────────────────────────────────────────────────

let db: Database | null = null;
let dbPromise: Promise<Database> | null = null;

async function getDb(): Promise<Database> {
  if (db) return db;

  if (!dbPromise) {
    dbPromise = (async () => {
      const loaded = await Database.load("sqlite:tama.db");
      await loaded.execute("PRAGMA busy_timeout = 5000;");
      await migrateLocalStorage();
      db = loaded;
      return loaded;
    })().catch((error) => {
      dbPromise = null;
      throw error;
    });
  }

  return dbPromise;
}

// ── Defaults ────────────────────────────────────────────────────────

const DEFAULT_USER_PROFILE: UserProfile = {
  jlpt_level: "N5",
  auto_adjust_level: false,
  estimated_level: "beginner",
  response_length: "natural",
  include_flashcard_vocab_in_conversations: true,
  interests: [],
  topics_covered: [],
  recent_struggles: [],
  total_sessions: 0,
};

// ── User Profile ────────────────────────────────────────────────────

interface ProfileRow {
  id: number;
  jlpt_level: string;
  auto_adjust_level: number;
  estimated_level: string;
  response_length: string;
  include_flashcard_vocab_in_conversations: number;
  user_name: string | null;
  age: number | null;
  about_you: string | null;
  interests: string;
  topics_covered: string;
  recent_struggles: string;
  total_sessions: number;
  voicevox_speaker_id: number | null;
  voicevox_speaker_name: string | null;
}

function rowToProfile(row: ProfileRow): UserProfile {
  return {
    jlpt_level: row.jlpt_level as UserProfile["jlpt_level"],
    auto_adjust_level: row.auto_adjust_level === 1,
    estimated_level: row.estimated_level as UserProfile["estimated_level"],
    response_length: row.response_length as UserProfile["response_length"],
    include_flashcard_vocab_in_conversations:
      row.include_flashcard_vocab_in_conversations === 1,
    name: row.user_name ?? undefined,
    age: row.age ?? undefined,
    aboutYou: row.about_you ?? undefined,
    interests: JSON.parse(row.interests || "[]"),
    topics_covered: JSON.parse(row.topics_covered || "[]"),
    recent_struggles: JSON.parse(row.recent_struggles || "[]"),
    total_sessions: row.total_sessions,
    voicevox_speaker_id: row.voicevox_speaker_id ?? undefined,
    voicevox_speaker_name: row.voicevox_speaker_name ?? undefined,
  };
}

export async function getUserProfile(): Promise<UserProfile> {
  const d = await getDb();
  const rows = await d.select<ProfileRow[]>("SELECT * FROM user_profile WHERE id = 1");
  if (rows.length > 0) return rowToProfile(rows[0]);
  return { ...DEFAULT_USER_PROFILE };
}

export async function saveUserProfile(profile: UserProfile): Promise<void> {
  const d = await getDb();
  await d.execute(
    `UPDATE user_profile SET
      jlpt_level = $1, auto_adjust_level = $2, estimated_level = $3,
      response_length = $4, include_flashcard_vocab_in_conversations = $5,
      user_name = $6, age = $7, about_you = $8,
      interests = $9, topics_covered = $10,
      recent_struggles = $11, total_sessions = $12,
      voicevox_speaker_id = $13, voicevox_speaker_name = $14
    WHERE id = 1`,
    [
      profile.jlpt_level,
      profile.auto_adjust_level ? 1 : 0,
      profile.estimated_level,
      profile.response_length,
      profile.include_flashcard_vocab_in_conversations ? 1 : 0,
      profile.name ?? null,
      profile.age ?? null,
      profile.aboutYou ?? null,
      JSON.stringify(profile.interests),
      JSON.stringify(profile.topics_covered),
      JSON.stringify(profile.recent_struggles),
      profile.total_sessions,
      profile.voicevox_speaker_id ?? null,
      profile.voicevox_speaker_name ?? null,
    ]
  );
}

export async function updateUserProfile(updates: Partial<UserProfile>): Promise<UserProfile> {
  const current = await getUserProfile();
  const updated = { ...current, ...updates };
  await saveUserProfile(updated);
  return updated;
}

// ── Vocabulary ──────────────────────────────────────────────────────

interface VocabRow {
  id: string;
  word: string;
  reading: string;
  meaning: string;
  example: string;
  source_session: string;
  interval_days: number;
  ease_factor: number;
  next_review: string;
  times_seen_in_conversation: number;
  times_reviewed: number;
  repetitions?: number;
}

function rowToVocab(row: VocabRow): VocabItem {
  const inferredRepetitions =
    row.interval_days >= 6 ? 2 : row.times_reviewed > 0 ? 1 : 0;
  return {
    id: row.id,
    word: row.word,
    reading: row.reading,
    meaning: row.meaning,
    example: row.example,
    source_session: row.source_session,
    interval: row.interval_days,
    ease_factor: row.ease_factor,
    next_review: row.next_review,
    times_seen_in_conversation: row.times_seen_in_conversation,
    times_reviewed: row.times_reviewed,
    repetitions:
      typeof row.repetitions === "number" && Number.isFinite(row.repetitions)
        ? Math.max(0, Math.floor(row.repetitions))
        : inferredRepetitions,
  };
}

export async function getVocabulary(): Promise<VocabItem[]> {
  const d = await getDb();
  const rows = await d.select<VocabRow[]>("SELECT * FROM vocab_items");
  return rows.map(rowToVocab);
}

export async function addVocabItem(
  item: Omit<VocabItem, "id" | "interval" | "ease_factor" | "next_review" | "times_seen_in_conversation" | "times_reviewed" | "repetitions">
): Promise<VocabItem> {
  const d = await getDb();
  const id = crypto.randomUUID();
  const now = formatLocalDate();
  await d.execute(
    `INSERT INTO vocab_items (id, word, reading, meaning, example, source_session, interval_days, ease_factor, next_review, times_seen_in_conversation, times_reviewed, repetitions)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [id, item.word, item.reading, item.meaning, item.example, item.source_session, 1, 2.5, now, 0, 0, 0]
  );
  return {
    ...item,
    id,
    interval: 1,
    ease_factor: 2.5,
    next_review: now,
    times_seen_in_conversation: 0,
    times_reviewed: 0,
    repetitions: 0,
  };
}

export async function updateVocabItem(id: string, updates: Partial<VocabItem>): Promise<VocabItem | null> {
  const d = await getDb();
  const rows = await d.select<VocabRow[]>("SELECT * FROM vocab_items WHERE id = $1", [id]);
  if (rows.length === 0) return null;

  const current = rowToVocab(rows[0]);
  const updated = { ...current, ...updates };

  await d.execute(
    `UPDATE vocab_items SET
      word = $1, reading = $2, meaning = $3, example = $4, source_session = $5,
      interval_days = $6, ease_factor = $7, next_review = $8,
      times_seen_in_conversation = $9, times_reviewed = $10, repetitions = $11
    WHERE id = $12`,
    [
      updated.word, updated.reading, updated.meaning, updated.example,
      updated.source_session, updated.interval, updated.ease_factor,
      updated.next_review, updated.times_seen_in_conversation,
      updated.times_reviewed, updated.repetitions, id,
    ]
  );
  return updated;
}

export async function deleteVocabItem(id: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM vocab_items WHERE id = $1", [id]);
  return result.rowsAffected > 0;
}

export async function getDueVocabulary(limit?: number): Promise<VocabItem[]> {
  const d = await getDb();
  const today = formatLocalDate();
  let sql = "SELECT * FROM vocab_items WHERE next_review <= $1 ORDER BY next_review ASC";
  const params: unknown[] = [today];
  if (limit) {
    sql += " LIMIT $2";
    params.push(limit);
  }
  const rows = await d.select<VocabRow[]>(sql, params);
  return rows.map(rowToVocab);
}

// ── Sessions ────────────────────────────────────────────────────────

interface SessionRow {
  id: string;
  date: string;
  scenario: string;
  messages: string;
  feedback: string | null;
  duration_seconds: number;
  run_mode: string | null;
}

function rowToSession(row: SessionRow): Session {
  const runMode =
    row.run_mode === "shadow" || row.run_mode === "conversation" ? row.run_mode : undefined;
  return {
    id: row.id,
    date: row.date,
    scenario: JSON.parse(row.scenario),
    messages: JSON.parse(row.messages),
    feedback: row.feedback ? JSON.parse(row.feedback) : null,
    duration_seconds: row.duration_seconds,
    run_mode: runMode,
  };
}

export async function getSessions(): Promise<Session[]> {
  const d = await getDb();
  const rows = await d.select<SessionRow[]>("SELECT * FROM sessions ORDER BY date DESC");
  return rows.map(rowToSession);
}

export async function saveSession(session: Session): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO sessions (id, date, scenario, messages, feedback, duration_seconds, run_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      session.id,
      session.date,
      JSON.stringify(session.scenario),
      JSON.stringify(session.messages),
      session.feedback ? JSON.stringify(session.feedback) : null,
      session.duration_seconds,
      session.run_mode ?? "conversation",
    ]
  );
}

export async function insertSessionIfMissing(session: Session): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute(
    `INSERT OR IGNORE INTO sessions (id, date, scenario, messages, feedback, duration_seconds, run_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      session.id,
      session.date,
      JSON.stringify(session.scenario),
      JSON.stringify(session.messages),
      session.feedback ? JSON.stringify(session.feedback) : null,
      session.duration_seconds,
      session.run_mode ?? "conversation",
    ]
  );
  return result.rowsAffected > 0;
}

export async function getLastSession(): Promise<Session | null> {
  const d = await getDb();
  const rows = await d.select<SessionRow[]>(
    `SELECT * FROM sessions
     WHERE COALESCE(json_extract(scenario, '$.id'), '') NOT LIKE 'ongoing-chat:%'
     ORDER BY date DESC
     LIMIT 1`
  );
  return rows.length > 0 ? rowToSession(rows[0]) : null;
}

export async function deleteSession(id: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM sessions WHERE id = $1", [id]);
  return result.rowsAffected > 0;
}

export async function deleteAllSessions(): Promise<number> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM sessions");
  return result.rowsAffected;
}

export interface SenseiAccountSummaryData {
  stats: {
    sessionCount: number;
    vocabularyCount: number;
    dueVocabularyCount: number;
    ongoingChatCount: number;
    customScenarioCount: number;
  };
  recentSessions: Array<{
    date: string;
    title: string;
    title_ja: string;
  }>;
  activeChats: Array<{
    name: string;
    persona: string;
    lastActiveAt: string;
  }>;
  customScenarios: Array<{
    title: string;
    title_ja: string;
  }>;
}

interface CountRow {
  count: number;
}

interface RecentSessionSummaryRow {
  date: string;
  scenario: string;
}

interface ActiveChatSummaryRow {
  name: string;
  persona: string;
  last_active_at: string;
}

interface CustomScenarioSummaryRow {
  title: string;
  title_ja: string;
}

/**
 * Lightweight aggregate query for Sensei account context using SQL COUNT(*) and
 * bounded LIMIT projections instead of loading entire history tables into memory.
 */
export async function getSenseiAccountSummaryData(): Promise<SenseiAccountSummaryData> {
  const d = await getDb();
  const today = formatLocalDate();

  const [
    sessionCountRows,
    vocabCountRows,
    dueVocabCountRows,
    chatCountRows,
    scenarioCountRows,
    recentSessionRows,
    activeChatRows,
    customScenarioRows,
  ] = await Promise.all([
    d.select<CountRow[]>("SELECT COUNT(*) AS count FROM sessions"),
    d.select<CountRow[]>("SELECT COUNT(*) AS count FROM vocab_items"),
    d.select<CountRow[]>("SELECT COUNT(*) AS count FROM vocab_items WHERE next_review <= $1", [today]),
    d.select<CountRow[]>("SELECT COUNT(*) AS count FROM ongoing_chats"),
    d.select<CountRow[]>("SELECT COUNT(*) AS count FROM custom_scenarios"),
    d.select<RecentSessionSummaryRow[]>("SELECT date, scenario FROM sessions ORDER BY date DESC LIMIT 3"),
    d.select<ActiveChatSummaryRow[]>(
      "SELECT name, persona, last_active_at FROM ongoing_chats ORDER BY last_active_at DESC LIMIT 3"
    ),
    d.select<CustomScenarioSummaryRow[]>("SELECT title, title_ja FROM custom_scenarios LIMIT 5"),
  ]);

  const recentSessions = recentSessionRows.map((row) => {
    const scenario = JSON.parse(row.scenario) as Pick<Scenario, "title" | "title_ja">;
    return {
      date: row.date,
      title: scenario.title,
      title_ja: scenario.title_ja,
    };
  });

  const activeChats = activeChatRows.map((row) => ({
    name: row.name,
    persona: row.persona,
    lastActiveAt: row.last_active_at,
  }));

  return {
    stats: {
      sessionCount: sessionCountRows[0]?.count ?? 0,
      vocabularyCount: vocabCountRows[0]?.count ?? 0,
      dueVocabularyCount: dueVocabCountRows[0]?.count ?? 0,
      ongoingChatCount: chatCountRows[0]?.count ?? 0,
      customScenarioCount: scenarioCountRows[0]?.count ?? 0,
    },
    recentSessions,
    activeChats,
    customScenarios: customScenarioRows,
  };
}

// ── Flashcard Review Sessions ───────────────────────────────────────

interface FlashcardReviewSessionRow {
  id: string;
  date: string;
  duration_seconds: number;
  results: string;
}

function rowToFlashcardReviewSession(row: FlashcardReviewSessionRow): FlashcardReviewSession {
  return {
    id: row.id,
    date: row.date,
    duration_seconds: row.duration_seconds,
    results: JSON.parse(row.results || "[]"),
  };
}

export async function getFlashcardReviewSessions(): Promise<FlashcardReviewSession[]> {
  const d = await getDb();
  const rows = await d.select<FlashcardReviewSessionRow[]>(
    "SELECT * FROM flashcard_review_sessions ORDER BY date DESC"
  );
  return rows.map(rowToFlashcardReviewSession);
}

export async function saveFlashcardReviewSession(session: FlashcardReviewSession): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO flashcard_review_sessions (id, date, duration_seconds, results)
     VALUES ($1, $2, $3, $4)`,
    [session.id, session.date, session.duration_seconds, JSON.stringify(session.results)]
  );
}

// ── Study Plans ────────────────────────────────────────────────────

interface StudyPlanRow {
  id: string;
  date: string;
  generated_at: string;
  plan_json: string;
}

function rowToStudyPlan(row: StudyPlanRow): StudyPlan {
  const parsed = JSON.parse(row.plan_json) as StudyPlan;
  return {
    ...parsed,
    id: row.id,
    date: row.date,
    generatedAt: row.generated_at,
  };
}

export async function getStudyPlanByDate(date: string): Promise<StudyPlan | null> {
  const d = await getDb();
  const rows = await d.select<StudyPlanRow[]>(
    "SELECT * FROM study_plans WHERE date = $1 ORDER BY datetime(generated_at) DESC LIMIT 1",
    [date]
  );
  return rows.length > 0 ? rowToStudyPlan(rows[0]) : null;
}

export async function getStudyPlans(): Promise<StudyPlan[]> {
  const d = await getDb();
  const rows = await d.select<StudyPlanRow[]>(
    "SELECT * FROM study_plans ORDER BY date DESC, datetime(generated_at) DESC"
  );
  return rows.map(rowToStudyPlan);
}

export async function saveStudyPlan(plan: StudyPlan): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO study_plans (id, date, generated_at, plan_json)
     VALUES ($1, $2, $3, $4)`,
    [plan.id, plan.date, plan.generatedAt, JSON.stringify(plan)]
  );
}

// ── Custom Scenarios ────────────────────────────────────────────────

interface ScenarioRow {
  id: string;
  title: string;
  title_ja: string;
  description: string;
  setting: string;
  character_role: string;
  objectives: string;
  custom_prompt: string | null;
}

function rowToScenario(row: ScenarioRow): Scenario {
  return {
    id: row.id,
    title: row.title,
    title_ja: row.title_ja,
    description: row.description,
    setting: row.setting,
    character_role: row.character_role,
    objectives: JSON.parse(row.objectives || "[]"),
    isCustom: true,
    custom_prompt: row.custom_prompt ?? undefined,
  };
}

export async function getCustomScenarios(): Promise<Scenario[]> {
  const d = await getDb();
  const rows = await d.select<ScenarioRow[]>("SELECT * FROM custom_scenarios");
  return rows.map(rowToScenario);
}

export async function addCustomScenario(
  scenario: Omit<Scenario, "id" | "isCustom">
): Promise<Scenario> {
  const d = await getDb();
  const id = `custom_${crypto.randomUUID()}`;
  await d.execute(
    `INSERT INTO custom_scenarios (id, title, title_ja, description, setting, character_role, objectives, custom_prompt)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id, scenario.title, scenario.title_ja, scenario.description,
      scenario.setting, scenario.character_role,
      JSON.stringify(scenario.objectives), scenario.custom_prompt ?? null,
    ]
  );
  return { ...scenario, id, isCustom: true };
}

export async function updateCustomScenario(
  id: string,
  updates: Partial<Omit<Scenario, "id" | "isCustom">>
): Promise<Scenario | null> {
  const d = await getDb();
  const rows = await d.select<ScenarioRow[]>("SELECT * FROM custom_scenarios WHERE id = $1", [id]);
  if (rows.length === 0) return null;

  const current = rowToScenario(rows[0]);
  const updated = { ...current, ...updates };

  await d.execute(
    `UPDATE custom_scenarios SET
      title = $1, title_ja = $2, description = $3, setting = $4,
      character_role = $5, objectives = $6, custom_prompt = $7
    WHERE id = $8`,
    [
      updated.title, updated.title_ja, updated.description, updated.setting,
      updated.character_role, JSON.stringify(updated.objectives),
      updated.custom_prompt ?? null, id,
    ]
  );
  return updated;
}

export async function deleteCustomScenario(id: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM custom_scenarios WHERE id = $1", [id]);
  return result.rowsAffected > 0;
}

// ── Shadow Scripts ──────────────────────────────────────────────────

interface ShadowScriptRow {
  id: string;
  scenario_id: string;
  generated_at: string;
  turns: string;
  focus_phrases: string;
}

function rowToShadowScript(row: ShadowScriptRow): ShadowScript {
  return {
    id: row.id,
    scenarioId: row.scenario_id,
    generatedAt: row.generated_at,
    turns: JSON.parse(row.turns || "[]"),
    focusPhrases: JSON.parse(row.focus_phrases || "[]"),
  };
}

export async function getShadowScript(scenarioId: string): Promise<ShadowScript | null> {
  const d = await getDb();
  const rows = await d.select<ShadowScriptRow[]>(
    "SELECT * FROM shadow_scripts WHERE scenario_id = $1 ORDER BY datetime(generated_at) DESC LIMIT 1",
    [scenarioId]
  );
  return rows.length > 0 ? rowToShadowScript(rows[0]) : null;
}

export async function getShadowScripts(): Promise<ShadowScript[]> {
  const d = await getDb();
  const rows = await d.select<ShadowScriptRow[]>(
    "SELECT * FROM shadow_scripts ORDER BY datetime(generated_at) DESC"
  );
  return rows.map(rowToShadowScript);
}

export async function saveShadowScript(script: ShadowScript): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO shadow_scripts (id, scenario_id, generated_at, turns, focus_phrases)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      script.id,
      script.scenarioId,
      script.generatedAt,
      JSON.stringify(script.turns),
      JSON.stringify(script.focusPhrases),
    ]
  );
}

export async function deleteShadowScript(scenarioId: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM shadow_scripts WHERE scenario_id = $1", [scenarioId]);
  return result.rowsAffected > 0;
}

// ── Ongoing Chats ───────────────────────────────────────────────────

interface ChatRow {
  id: string;
  name: string;
  persona: string;
  messages: string;
  summary: string;
  created_at: string;
  last_active_at: string;
  total_messages: number;
  last_feedback_at_total: number;
}

function rowToChat(row: ChatRow): OngoingChat {
  return {
    id: row.id,
    name: row.name,
    persona: row.persona,
    messages: JSON.parse(row.messages || "[]"),
    summary: row.summary,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    totalMessages: row.total_messages,
    lastFeedbackAtTotal: row.last_feedback_at_total,
  };
}

export async function getOngoingChats(): Promise<OngoingChat[]> {
  const d = await getDb();
  const rows = await d.select<ChatRow[]>("SELECT * FROM ongoing_chats ORDER BY last_active_at DESC");
  return rows.map(rowToChat);
}

export async function getOngoingChat(id: string): Promise<OngoingChat | null> {
  const d = await getDb();
  const rows = await d.select<ChatRow[]>("SELECT * FROM ongoing_chats WHERE id = $1", [id]);
  return rows.length > 0 ? rowToChat(rows[0]) : null;
}

export async function saveOngoingChat(chat: OngoingChat): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO ongoing_chats (id, name, persona, messages, summary, created_at, last_active_at, total_messages, last_feedback_at_total)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      chat.id, chat.name, chat.persona, JSON.stringify(chat.messages),
      chat.summary, chat.createdAt, chat.lastActiveAt,
      chat.totalMessages, chat.lastFeedbackAtTotal,
    ]
  );
}

export async function createOngoingChat(name: string, persona: string): Promise<OngoingChat> {
  const chat: OngoingChat = {
    id: crypto.randomUUID(),
    name,
    persona,
    messages: [],
    summary: "",
    createdAt: new Date().toISOString(),
    lastActiveAt: new Date().toISOString(),
    totalMessages: 0,
    lastFeedbackAtTotal: 0,
  };
  await saveOngoingChat(chat);
  return chat;
}

export async function updateOngoingChatMeta(
  id: string,
  updates: Partial<Pick<OngoingChat, "name" | "persona">>
): Promise<OngoingChat | null> {
  const chat = await getOngoingChat(id);
  if (!chat) return null;
  const updated = { ...chat, ...updates };
  await saveOngoingChat(updated);
  return updated;
}

export async function deleteOngoingChat(id: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM ongoing_chats WHERE id = $1", [id]);
  return result.rowsAffected > 0;
}

export async function deleteAllOngoingChats(): Promise<number> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM ongoing_chats");
  return result.rowsAffected;
}

// ── Sensei thread ───────────────────────────────────────────────────

interface SenseiRow {
  id: string;
  messages: string;
  summary: string;
  created_at: string;
  last_active_at: string;
  total_messages: number;
}

function rowToSenseiThread(row: SenseiRow): SenseiThread {
  return {
    id: row.id,
    messages: JSON.parse(row.messages || "[]"),
    summary: row.summary,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    totalMessages: row.total_messages,
  };
}

export async function getSenseiThread(id = "global"): Promise<SenseiThread | null> {
  const d = await getDb();
  const rows = await d.select<SenseiRow[]>("SELECT * FROM sensei_threads WHERE id = $1", [id]);
  return rows.length > 0 ? rowToSenseiThread(rows[0]) : null;
}

export async function getSenseiThreads(): Promise<SenseiThread[]> {
  const d = await getDb();
  const rows = await d.select<SenseiRow[]>(
    "SELECT * FROM sensei_threads ORDER BY datetime(last_active_at) DESC, datetime(created_at) DESC"
  );
  return rows.map(rowToSenseiThread);
}

export async function saveSenseiThread(thread: SenseiThread): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO sensei_threads (id, messages, summary, created_at, last_active_at, total_messages)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      thread.id,
      JSON.stringify(thread.messages),
      thread.summary,
      thread.createdAt,
      thread.lastActiveAt,
      thread.totalMessages,
    ]
  );
}

export async function deleteSenseiThread(id: string): Promise<boolean> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM sensei_threads WHERE id = $1", [id]);
  return result.rowsAffected > 0;
}

export async function deleteAllSenseiThreads(): Promise<number> {
  const d = await getDb();
  const result = await d.execute("DELETE FROM sensei_threads");
  return result.rowsAffected;
}

// ── Dictionary Gloss Translation Cache ──────────────────────────────

interface DictGlossCacheRow {
  glosses_json: string;
}

export async function getCachedDictionaryGlosses(
  entryId: string,
  language: string,
  model: string
): Promise<string[] | null> {
  const d = await getDb();
  const rows = await d.select<DictGlossCacheRow[]>(
    `SELECT glosses_json FROM dict_gloss_cache
     WHERE entry_id = $1 AND language = $2 AND model = $3`,
    [entryId, language, model]
  );
  if (rows.length === 0) return null;
  try {
    const parsed = JSON.parse(rows[0].glosses_json) as unknown;
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export const MAX_DICT_GLOSS_CACHE_ENTRIES = 2000;

export async function saveCachedDictionaryGlosses(
  entryId: string,
  language: string,
  model: string,
  glosses: string[]
): Promise<void> {
  const d = await getDb();
  await d.execute(
    `INSERT OR REPLACE INTO dict_gloss_cache (entry_id, language, model, glosses_json, updated_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [entryId, language, model, JSON.stringify(glosses), new Date().toISOString()]
  );
  await d.execute(
    `DELETE FROM dict_gloss_cache
     WHERE rowid NOT IN (
       SELECT rowid FROM dict_gloss_cache
       ORDER BY updated_at DESC, rowid DESC
       LIMIT $1
     )`,
    [MAX_DICT_GLOSS_CACHE_ENTRIES]
  );
}

// ── Clear All Data ──────────────────────────────────────────────────

export async function clearAllData(): Promise<void> {
  await getDb();
  await invoke("clear_all_data");
}

export async function replaceAccountBundle(bundle: AccountBundleV1): Promise<void> {
  await getDb();
  await invoke("replace_account_bundle", { bundle });
}

// ── localStorage → SQLite migration ─────────────────────────────────

const LS_MIGRATION_KEY = "tama_sqlite_migrated";

const OLD_KEYS = {
  USER_PROFILE: "tama_user_profile",
  VOCABULARY: "tama_vocabulary",
  SESSIONS: "tama_sessions",
  CUSTOM_SCENARIOS: "tama_custom_scenarios",
  ONGOING_CHATS: "tama_ongoing_chats",
} as const;

async function migrateLocalStorage(): Promise<void> {
  if (localStorage.getItem(LS_MIGRATION_KEY)) return;
  const hadLegacyData = Object.values(OLD_KEYS).some((key) => localStorage.getItem(key) !== null);

  async function migrateKey(key: string, kind: string): Promise<boolean> {
    const json = localStorage.getItem(key);
    if (json === null) return true;

    try {
      const payload = JSON.parse(json) as unknown;
      await invoke("migrate_legacy_local_storage_entry", { kind, payload });
      localStorage.removeItem(key);
      return true;
    } catch (error) {
      console.error(`Failed to migrate legacy data from ${key}; source data was preserved.`, error);
      return false;
    }
  }

  const results = [
    await migrateKey(OLD_KEYS.USER_PROFILE, "user_profile"),
    await migrateKey(OLD_KEYS.VOCABULARY, "vocabulary"),
    await migrateKey(OLD_KEYS.SESSIONS, "sessions"),
    await migrateKey(OLD_KEYS.CUSTOM_SCENARIOS, "custom_scenarios"),
    await migrateKey(OLD_KEYS.ONGOING_CHATS, "ongoing_chats"),
  ];

  if (hadLegacyData && results.every(Boolean)) {
    console.log("Migrated localStorage data to SQLite");
  }

  if (results.every(Boolean)) {
    localStorage.setItem(LS_MIGRATION_KEY, "1");
  }
}
