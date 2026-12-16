use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;
use serde_json::Value;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous};
use sqlx::{Sqlite, SqlitePool, Transaction};
use tauri::{AppHandle, Manager};

const DB_FILENAME: &str = "tama.db";

/// Resolve the SQLite database path identically to `tauri-plugin-sql`:
/// `app.path().app_config_dir()?.join("tama.db")`.
pub fn resolve_db_path(app: &AppHandle) -> Result<PathBuf, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to resolve app config dir: {e}"))?;
    std::fs::create_dir_all(&config_dir)
        .map_err(|e| format!("Failed to create app config dir: {e}"))?;
    Ok(config_dir.join(DB_FILENAME))
}

async fn open_sqlite_pool(path: &Path) -> Result<SqlitePool, String> {
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .busy_timeout(Duration::from_secs(5))
        .synchronous(SqliteSynchronous::Normal);

    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(options)
        .await
        .map_err(|e| format!("Failed to open SQLite database: {e}"))
}

/// Enable WAL journal mode and busy timeout on the app's SQLite database.
pub async fn ensure_wal_mode(app: &AppHandle) {
    let path = match resolve_db_path(app) {
        Ok(p) => p,
        Err(e) => {
            log::warn!("Skipping SQLite WAL initialization: {e}");
            return;
        }
    };
    match open_sqlite_pool(&path).await {
        Ok(pool) => {
            let _ = sqlx::query("PRAGMA journal_mode = WAL;")
                .execute(&pool)
                .await;
            let _ = sqlx::query("PRAGMA busy_timeout = 5000;")
                .execute(&pool)
                .await;
            pool.close().await;
        }
        Err(e) => {
            log::warn!("Failed to configure SQLite WAL mode: {e}");
        }
    }
}

// ── Deserialization payloads ────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct UserProfilePayload {
    pub jlpt_level: String,
    pub auto_adjust_level: bool,
    pub estimated_level: String,
    pub response_length: String,
    pub include_flashcard_vocab_in_conversations: bool,
    pub name: Option<String>,
    pub age: Option<i64>,
    #[serde(rename = "aboutYou")]
    pub about_you: Option<String>,
    pub interests: Vec<String>,
    pub topics_covered: Vec<String>,
    pub recent_struggles: Vec<String>,
    pub total_sessions: i64,
    pub voicevox_speaker_id: Option<i64>,
    pub voicevox_speaker_name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct VocabItemPayload {
    pub id: String,
    pub word: String,
    pub reading: String,
    pub meaning: String,
    #[serde(default)]
    pub example: String,
    #[serde(default)]
    pub source_session: String,
    pub interval: f64,
    pub ease_factor: f64,
    pub next_review: String,
    pub times_seen_in_conversation: i64,
    pub times_reviewed: i64,
    #[serde(default)]
    pub repetitions: Option<i64>,
}

fn resolve_vocab_repetitions(item: &VocabItemPayload) -> i64 {
    item.repetitions
        .unwrap_or_else(|| {
            if item.interval >= 6.0 {
                2
            } else if item.times_reviewed > 0 {
                1
            } else {
                0
            }
        })
        .max(0)
}

#[derive(Debug, Deserialize)]
pub struct SessionPayload {
    pub id: String,
    pub date: String,
    pub scenario: Value,
    pub messages: Value,
    pub feedback: Option<Value>,
    pub duration_seconds: i64,
    pub run_mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct FlashcardReviewSessionPayload {
    pub id: String,
    pub date: String,
    pub duration_seconds: i64,
    pub results: Value,
}

#[derive(Debug, Deserialize)]
pub struct ScenarioPayload {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub title_ja: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub setting: String,
    #[serde(default)]
    pub character_role: String,
    #[serde(default)]
    pub objectives: Vec<String>,
    pub custom_prompt: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ShadowScriptPayload {
    pub id: String,
    #[serde(rename = "scenarioId")]
    pub scenario_id: String,
    #[serde(rename = "generatedAt")]
    pub generated_at: String,
    pub turns: Value,
    #[serde(rename = "focusPhrases")]
    pub focus_phrases: Value,
}

#[derive(Debug, Deserialize)]
pub struct OngoingChatPayload {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub persona: String,
    pub messages: Value,
    #[serde(default)]
    pub summary: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "lastActiveAt")]
    pub last_active_at: String,
    #[serde(rename = "totalMessages")]
    pub total_messages: i64,
    #[serde(rename = "lastFeedbackAtTotal")]
    pub last_feedback_at_total: i64,
}

#[derive(Debug, Deserialize)]
pub struct SenseiThreadPayload {
    pub id: String,
    pub messages: Value,
    #[serde(default)]
    pub summary: String,
    #[serde(rename = "createdAt")]
    pub created_at: String,
    #[serde(rename = "lastActiveAt")]
    pub last_active_at: String,
    #[serde(rename = "totalMessages")]
    pub total_messages: i64,
}

#[derive(Debug, Deserialize)]
pub struct AccountBundlePayload {
    pub profile: UserProfilePayload,
    pub vocabulary: Vec<VocabItemPayload>,
    pub sessions: Vec<SessionPayload>,
    #[serde(rename = "flashcardReviewSessions")]
    pub flashcard_review_sessions: Option<Vec<FlashcardReviewSessionPayload>>,
    #[serde(rename = "studyPlans")]
    pub study_plans: Option<Vec<Value>>,
    #[serde(rename = "customScenarios")]
    pub custom_scenarios: Vec<ScenarioPayload>,
    #[serde(rename = "shadowScripts")]
    pub shadow_scripts: Option<Vec<ShadowScriptPayload>>,
    pub quizzes: Option<Vec<Value>>,
    #[serde(rename = "ongoingChats")]
    pub ongoing_chats: Vec<OngoingChatPayload>,
    pub sensei: Option<SenseiThreadPayload>,
    #[serde(rename = "senseiThreads")]
    pub sensei_threads: Option<Vec<SenseiThreadPayload>>,
}

#[derive(Debug, Deserialize)]
pub struct LegacyProfilePayload {
    pub jlpt_level: Option<String>,
    pub auto_adjust_level: Option<bool>,
    pub estimated_level: Option<String>,
    pub response_length: Option<String>,
    pub include_flashcard_vocab_in_conversations: Option<bool>,
    pub name: Option<String>,
    pub age: Option<i64>,
    #[serde(rename = "aboutYou")]
    pub about_you: Option<String>,
    pub interests: Option<Vec<String>>,
    pub topics_covered: Option<Vec<String>>,
    pub recent_struggles: Option<Vec<String>>,
    pub total_sessions: Option<i64>,
    pub voicevox_speaker_id: Option<i64>,
    pub voicevox_speaker_name: Option<String>,
}

fn require_json_string_field<'a>(
    value: &'a Value,
    field: &str,
    kind: &str,
) -> Result<&'a str, String> {
    value
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("Missing or invalid string field `{field}` in {kind}"))
}

fn to_json_string<T: serde::Serialize>(val: &T, label: &str) -> Result<String, String> {
    serde_json::to_string(val).map_err(|e| format!("Failed to serialize {label}: {e}"))
}

// ── Core transactional implementations ──────────────────────────────

/// Acquire a SQLite `BEGIN IMMEDIATE` write transaction upfront so concurrent
/// readers cannot trigger a `DEFERRED` -> write lock upgrade deadlock (`SQLITE_BUSY`).
async fn begin_immediate_tx<'a>(
    pool: &'a SqlitePool,
    context: &str,
) -> Result<Transaction<'a, Sqlite>, String> {
    pool.begin_with("BEGIN IMMEDIATE")
        .await
        .map_err(|e| format!("Failed to begin {context} transaction: {e}"))
}

pub async fn replace_account_bundle_in_pool(
    pool: &SqlitePool,
    bundle: &AccountBundlePayload,
) -> Result<(), String> {
    let mut tx = begin_immediate_tx(pool, "account restore").await?;

    sqlx::query("DELETE FROM vocab_items")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear vocab_items: {e}"))?;

    sqlx::query("DELETE FROM sessions")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear sessions: {e}"))?;

    if bundle.flashcard_review_sessions.is_some() {
        sqlx::query("DELETE FROM flashcard_review_sessions")
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to clear flashcard_review_sessions: {e}"))?;
    }

    if bundle.study_plans.is_some() {
        sqlx::query("DELETE FROM study_plans")
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to clear study_plans: {e}"))?;
    }

    sqlx::query("DELETE FROM quizzes")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear quizzes: {e}"))?;

    sqlx::query("DELETE FROM custom_scenarios")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear custom_scenarios: {e}"))?;

    if bundle.shadow_scripts.is_some() {
        sqlx::query("DELETE FROM shadow_scripts")
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to clear shadow_scripts: {e}"))?;
    }

    sqlx::query("DELETE FROM ongoing_chats")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear ongoing_chats: {e}"))?;

    sqlx::query("DELETE FROM sensei_threads")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear sensei_threads: {e}"))?;

    sqlx::query("DELETE FROM dict_gloss_cache")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to clear dict_gloss_cache: {e}"))?;

    sqlx::query("INSERT OR IGNORE INTO user_profile (id) VALUES (1)")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to ensure user_profile row: {e}"))?;

    let profile = &bundle.profile;
    sqlx::query(
        r#"UPDATE user_profile SET
            jlpt_level = ?1,
            auto_adjust_level = ?2,
            estimated_level = ?3,
            response_length = ?4,
            include_flashcard_vocab_in_conversations = ?5,
            user_name = ?6,
            age = ?7,
            about_you = ?8,
            interests = ?9,
            topics_covered = ?10,
            recent_struggles = ?11,
            total_sessions = ?12,
            voicevox_speaker_id = ?13,
            voicevox_speaker_name = ?14
        WHERE id = 1"#,
    )
    .bind(&profile.jlpt_level)
    .bind(if profile.auto_adjust_level {
        1_i64
    } else {
        0_i64
    })
    .bind(&profile.estimated_level)
    .bind(&profile.response_length)
    .bind(if profile.include_flashcard_vocab_in_conversations {
        1_i64
    } else {
        0_i64
    })
    .bind(&profile.name)
    .bind(profile.age)
    .bind(&profile.about_you)
    .bind(to_json_string(&profile.interests, "profile.interests")?)
    .bind(to_json_string(
        &profile.topics_covered,
        "profile.topics_covered",
    )?)
    .bind(to_json_string(
        &profile.recent_struggles,
        "profile.recent_struggles",
    )?)
    .bind(profile.total_sessions)
    .bind(profile.voicevox_speaker_id)
    .bind(&profile.voicevox_speaker_name)
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("Failed to update user_profile: {e}"))?;

    for item in &bundle.vocabulary {
        let repetitions = resolve_vocab_repetitions(item);
        sqlx::query(
            r#"INSERT INTO vocab_items
                (id, word, reading, meaning, example, source_session, interval_days, ease_factor, next_review, times_seen_in_conversation, times_reviewed, repetitions)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)"#,
        )
        .bind(&item.id)
        .bind(&item.word)
        .bind(&item.reading)
        .bind(&item.meaning)
        .bind(&item.example)
        .bind(&item.source_session)
        .bind(item.interval)
        .bind(item.ease_factor)
        .bind(&item.next_review)
        .bind(item.times_seen_in_conversation)
        .bind(item.times_reviewed)
        .bind(repetitions)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert vocab item `{}`: {e}", item.id))?;
    }

    for session in &bundle.sessions {
        let scenario_json = to_json_string(&session.scenario, "session.scenario")?;
        let messages_json = to_json_string(&session.messages, "session.messages")?;
        let feedback_json = match &session.feedback {
            Some(fb) => Some(to_json_string(fb, "session.feedback")?),
            None => None,
        };
        let run_mode = session.run_mode.as_deref().unwrap_or("conversation");

        sqlx::query(
            r#"INSERT INTO sessions
                (id, date, scenario, messages, feedback, duration_seconds, run_mode)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
        )
        .bind(&session.id)
        .bind(&session.date)
        .bind(scenario_json)
        .bind(messages_json)
        .bind(feedback_json)
        .bind(session.duration_seconds)
        .bind(run_mode)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert session `{}`: {e}", session.id))?;
    }

    if let Some(reviews) = &bundle.flashcard_review_sessions {
        for review in reviews {
            let results_json = to_json_string(&review.results, "flashcard_review.results")?;
            sqlx::query(
                r#"INSERT INTO flashcard_review_sessions (id, date, duration_seconds, results)
                   VALUES (?1, ?2, ?3, ?4)"#,
            )
            .bind(&review.id)
            .bind(&review.date)
            .bind(review.duration_seconds)
            .bind(results_json)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to insert flashcard review `{}`: {e}", review.id))?;
        }
    }

    if let Some(plans) = &bundle.study_plans {
        for plan in plans {
            let id = require_json_string_field(plan, "id", "study plan")?;
            let date = require_json_string_field(plan, "date", "study plan")?;
            let generated_at = require_json_string_field(plan, "generatedAt", "study plan")?;
            let plan_json = to_json_string(plan, "study_plan")?;

            sqlx::query(
                r#"INSERT INTO study_plans (id, date, generated_at, plan_json)
                   VALUES (?1, ?2, ?3, ?4)"#,
            )
            .bind(id)
            .bind(date)
            .bind(generated_at)
            .bind(plan_json)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to insert study plan `{id}`: {e}"))?;
        }
    }

    for scenario in &bundle.custom_scenarios {
        let objectives_json = to_json_string(&scenario.objectives, "scenario.objectives")?;
        sqlx::query(
            r#"INSERT INTO custom_scenarios
                (id, title, title_ja, description, setting, character_role, objectives, custom_prompt)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)"#,
        )
        .bind(&scenario.id)
        .bind(&scenario.title)
        .bind(&scenario.title_ja)
        .bind(&scenario.description)
        .bind(&scenario.setting)
        .bind(&scenario.character_role)
        .bind(objectives_json)
        .bind(&scenario.custom_prompt)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert custom scenario `{}`: {e}", scenario.id))?;
    }

    if let Some(scripts) = &bundle.shadow_scripts {
        for script in scripts {
            let turns_json = to_json_string(&script.turns, "shadow_script.turns")?;
            let phrases_json = to_json_string(&script.focus_phrases, "shadow_script.focusPhrases")?;
            sqlx::query(
                r#"INSERT INTO shadow_scripts (id, scenario_id, generated_at, turns, focus_phrases)
                   VALUES (?1, ?2, ?3, ?4, ?5)"#,
            )
            .bind(&script.id)
            .bind(&script.scenario_id)
            .bind(&script.generated_at)
            .bind(turns_json)
            .bind(phrases_json)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to insert shadow script `{}`: {e}", script.id))?;
        }
    }

    // Legacy backup field `bundle.quizzes` is intentionally accepted and ignored
    // so older backup files restore cleanly without re-populating the retired table.
    let _legacy_quizzes = &bundle.quizzes;

    for chat in &bundle.ongoing_chats {
        let messages_json = to_json_string(&chat.messages, "ongoing_chat.messages")?;
        sqlx::query(
            r#"INSERT INTO ongoing_chats
                (id, name, persona, messages, summary, created_at, last_active_at, total_messages, last_feedback_at_total)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)"#,
        )
        .bind(&chat.id)
        .bind(&chat.name)
        .bind(&chat.persona)
        .bind(messages_json)
        .bind(&chat.summary)
        .bind(&chat.created_at)
        .bind(&chat.last_active_at)
        .bind(chat.total_messages)
        .bind(chat.last_feedback_at_total)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert ongoing chat `{}`: {e}", chat.id))?;
    }

    let sensei_threads: Vec<&SenseiThreadPayload> = match &bundle.sensei_threads {
        Some(list) => list.iter().collect(),
        None => bundle.sensei.iter().collect(),
    };

    for thread in sensei_threads {
        let messages_json = to_json_string(&thread.messages, "sensei_thread.messages")?;
        sqlx::query(
            r#"INSERT INTO sensei_threads
                (id, messages, summary, created_at, last_active_at, total_messages)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
        )
        .bind(&thread.id)
        .bind(messages_json)
        .bind(&thread.summary)
        .bind(&thread.created_at)
        .bind(&thread.last_active_at)
        .bind(thread.total_messages)
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to insert sensei thread `{}`: {e}", thread.id))?;
    }

    tx.commit()
        .await
        .map_err(|e| format!("Failed to commit account restore transaction: {e}"))?;

    Ok(())
}

pub async fn clear_all_data_in_pool(pool: &SqlitePool) -> Result<(), String> {
    let mut tx = begin_immediate_tx(pool, "clear").await?;

    for table in [
        "vocab_items",
        "sessions",
        "flashcard_review_sessions",
        "study_plans",
        "quizzes",
        "custom_scenarios",
        "shadow_scripts",
        "ongoing_chats",
        "sensei_threads",
        "dict_gloss_cache",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to clear {table}: {e}"))?;
    }

    sqlx::query("INSERT OR IGNORE INTO user_profile (id) VALUES (1)")
        .execute(&mut *tx)
        .await
        .map_err(|e| format!("Failed to ensure user_profile row: {e}"))?;

    sqlx::query(
        r#"UPDATE user_profile SET
            jlpt_level='N5',
            auto_adjust_level=0,
            estimated_level='beginner',
            response_length='natural',
            include_flashcard_vocab_in_conversations=1,
            user_name=NULL,
            age=NULL,
            about_you=NULL,
            interests='[]',
            topics_covered='[]',
            recent_struggles='[]',
            total_sessions=0,
            voicevox_speaker_id=NULL,
            voicevox_speaker_name=NULL
        WHERE id=1"#,
    )
    .execute(&mut *tx)
    .await
    .map_err(|e| format!("Failed to reset user_profile: {e}"))?;

    tx.commit()
        .await
        .map_err(|e| format!("Failed to commit clear transaction: {e}"))?;

    Ok(())
}

pub async fn migrate_legacy_entry_in_pool(
    pool: &SqlitePool,
    kind: &str,
    payload: Value,
) -> Result<(), String> {
    let mut tx = begin_immediate_tx(pool, "migration").await?;

    match kind {
        "user_profile" => {
            let p: LegacyProfilePayload = serde_json::from_value(payload)
                .map_err(|e| format!("Invalid legacy user_profile payload: {e}"))?;
            sqlx::query("INSERT OR IGNORE INTO user_profile (id) VALUES (1)")
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to ensure user_profile row: {e}"))?;
            sqlx::query(
                r#"UPDATE user_profile SET
                    jlpt_level=?1, auto_adjust_level=?2, estimated_level=?3,
                    response_length=?4, include_flashcard_vocab_in_conversations=?5,
                    user_name=?6, age=?7, about_you=?8,
                    interests=?9, topics_covered=?10,
                    recent_struggles=?11, total_sessions=?12,
                    voicevox_speaker_id=?13, voicevox_speaker_name=?14
                WHERE id=1"#,
            )
            .bind(p.jlpt_level.as_deref().unwrap_or("N5"))
            .bind(if p.auto_adjust_level.unwrap_or(false) {
                1_i64
            } else {
                0_i64
            })
            .bind(p.estimated_level.as_deref().unwrap_or("beginner"))
            .bind(p.response_length.as_deref().unwrap_or("natural"))
            .bind(
                if p.include_flashcard_vocab_in_conversations == Some(false) {
                    0_i64
                } else {
                    1_i64
                },
            )
            .bind(&p.name)
            .bind(p.age)
            .bind(&p.about_you)
            .bind(to_json_string(
                &p.interests.unwrap_or_default(),
                "legacy interests",
            )?)
            .bind(to_json_string(
                &p.topics_covered.unwrap_or_default(),
                "legacy topics_covered",
            )?)
            .bind(to_json_string(
                &p.recent_struggles.unwrap_or_default(),
                "legacy recent_struggles",
            )?)
            .bind(p.total_sessions.unwrap_or(0))
            .bind(p.voicevox_speaker_id)
            .bind(&p.voicevox_speaker_name)
            .execute(&mut *tx)
            .await
            .map_err(|e| format!("Failed to migrate user_profile: {e}"))?;
        }
        "vocabulary" => {
            let items: Vec<VocabItemPayload> = serde_json::from_value(payload)
                .map_err(|e| format!("Invalid legacy vocabulary payload: {e}"))?;
            for v in items {
                let repetitions = resolve_vocab_repetitions(&v);
                sqlx::query(
                    r#"INSERT OR IGNORE INTO vocab_items
                        (id, word, reading, meaning, example, source_session, interval_days, ease_factor, next_review, times_seen_in_conversation, times_reviewed, repetitions)
                       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)"#,
                )
                .bind(&v.id)
                .bind(&v.word)
                .bind(&v.reading)
                .bind(&v.meaning)
                .bind(&v.example)
                .bind(&v.source_session)
                .bind(v.interval)
                .bind(v.ease_factor)
                .bind(&v.next_review)
                .bind(v.times_seen_in_conversation)
                .bind(v.times_reviewed)
                .bind(repetitions)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to migrate vocab `{}`: {e}", v.id))?;
            }
        }
        "sessions" => {
            let sessions: Vec<SessionPayload> = serde_json::from_value(payload)
                .map_err(|e| format!("Invalid legacy sessions payload: {e}"))?;
            for s in sessions {
                let feedback_json = match &s.feedback {
                    Some(fb) => Some(to_json_string(fb, "legacy feedback")?),
                    None => None,
                };
                sqlx::query(
                    r#"INSERT OR IGNORE INTO sessions
                        (id, date, scenario, messages, feedback, duration_seconds)
                       VALUES (?1,?2,?3,?4,?5,?6)"#,
                )
                .bind(&s.id)
                .bind(&s.date)
                .bind(to_json_string(&s.scenario, "legacy scenario")?)
                .bind(to_json_string(&s.messages, "legacy messages")?)
                .bind(feedback_json)
                .bind(s.duration_seconds)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to migrate session `{}`: {e}", s.id))?;
            }
        }
        "custom_scenarios" => {
            let scenarios: Vec<ScenarioPayload> = serde_json::from_value(payload)
                .map_err(|e| format!("Invalid legacy custom_scenarios payload: {e}"))?;
            for sc in scenarios {
                sqlx::query(
                    r#"INSERT OR IGNORE INTO custom_scenarios
                        (id, title, title_ja, description, setting, character_role, objectives, custom_prompt)
                       VALUES (?1,?2,?3,?4,?5,?6,?7,?8)"#,
                )
                .bind(&sc.id)
                .bind(&sc.title)
                .bind(&sc.title_ja)
                .bind(&sc.description)
                .bind(&sc.setting)
                .bind(&sc.character_role)
                .bind(to_json_string(&sc.objectives, "legacy objectives")?)
                .bind(&sc.custom_prompt)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to migrate scenario `{}`: {e}", sc.id))?;
            }
        }
        "ongoing_chats" => {
            let chats: Vec<OngoingChatPayload> = serde_json::from_value(payload)
                .map_err(|e| format!("Invalid legacy ongoing_chats payload: {e}"))?;
            for c in chats {
                sqlx::query(
                    r#"INSERT OR IGNORE INTO ongoing_chats
                        (id, name, persona, messages, summary, created_at, last_active_at, total_messages, last_feedback_at_total)
                       VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)"#,
                )
                .bind(&c.id)
                .bind(&c.name)
                .bind(&c.persona)
                .bind(to_json_string(&c.messages, "legacy chat messages")?)
                .bind(&c.summary)
                .bind(&c.created_at)
                .bind(&c.last_active_at)
                .bind(c.total_messages)
                .bind(c.last_feedback_at_total)
                .execute(&mut *tx)
                .await
                .map_err(|e| format!("Failed to migrate ongoing chat `{}`: {e}", c.id))?;
            }
        }
        other => return Err(format!("Unknown legacy migration kind: {other}")),
    }

    tx.commit()
        .await
        .map_err(|e| format!("Failed to commit legacy migration: {e}"))?;
    Ok(())
}

// ── Tauri Commands ──────────────────────────────────────────────────

#[tauri::command]
pub async fn replace_account_bundle(
    app: AppHandle,
    bundle: AccountBundlePayload,
) -> Result<(), String> {
    let path = resolve_db_path(&app)?;
    let pool = open_sqlite_pool(&path).await?;
    let result = replace_account_bundle_in_pool(&pool, &bundle).await;
    pool.close().await;
    result
}

#[tauri::command]
pub async fn clear_all_data(app: AppHandle) -> Result<(), String> {
    let path = resolve_db_path(&app)?;
    let pool = open_sqlite_pool(&path).await?;
    let result = clear_all_data_in_pool(&pool).await;
    pool.close().await;
    result
}

#[tauri::command]
pub async fn migrate_legacy_local_storage_entry(
    app: AppHandle,
    kind: String,
    payload: Value,
) -> Result<(), String> {
    let path = resolve_db_path(&app)?;
    let pool = open_sqlite_pool(&path).await?;
    let result = migrate_legacy_entry_in_pool(&pool, &kind, payload).await;
    pool.close().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sqlx::Row;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DB_COUNTER: AtomicU64 = AtomicU64::new(0);

    fn run_async<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("create tokio runtime")
            .block_on(future)
    }

    struct TempDb {
        path: PathBuf,
    }

    impl TempDb {
        fn new(label: &str) -> Self {
            let n = TEST_DB_COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir()
                .join(format!("tama_test_{label}_{}_{n}.db", std::process::id()));
            let _ = std::fs::remove_file(&path);
            Self { path }
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
            let _ = std::fs::remove_file(format!("{}-wal", self.path.display()));
            let _ = std::fs::remove_file(format!("{}-shm", self.path.display()));
        }
    }

    async fn setup_test_pool(path: &Path) -> SqlitePool {
        let pool = open_sqlite_pool(path).await.expect("open pool");
        for migration in crate::db_migrations() {
            sqlx::raw_sql(migration.sql)
                .execute(&pool)
                .await
                .unwrap_or_else(|e| panic!("migration {} failed: {e}", migration.version));
        }
        pool
    }

    fn sample_bundle_json() -> Value {
        json!({
            "profile": {
                "jlpt_level": "N4",
                "auto_adjust_level": true,
                "estimated_level": "intermediate",
                "response_length": "natural",
                "include_flashcard_vocab_in_conversations": true,
                "name": "Aki",
                "age": 26,
                "aboutYou": "Coffee lover",
                "interests": ["travel"],
                "topics_covered": ["cafe"],
                "recent_struggles": ["keigo"],
                "total_sessions": 5,
                "voicevox_speaker_id": 2,
                "voicevox_speaker_name": "四国めたん"
            },
            "vocabulary": [
                {
                    "id": "v-1",
                    "word": "予約",
                    "reading": "よやく",
                    "meaning": "reservation",
                    "example": "ホテルを予約しました。",
                    "source_session": "2026-01-01",
                    "interval": 6,
                    "ease_factor": 2.5,
                    "next_review": "2026-01-07",
                    "times_seen_in_conversation": 2,
                    "times_reviewed": 2
                }
            ],
            "sessions": [
                {
                    "id": "s-1",
                    "date": "2026-01-01T10:00:00Z",
                    "scenario": {"id": "cafe", "title": "Cafe"},
                    "messages": [],
                    "feedback": null,
                    "duration_seconds": 120,
                    "run_mode": "conversation"
                }
            ],
            "flashcardReviewSessions": [],
            "studyPlans": [],
            "customScenarios": [],
            "shadowScripts": [],
            "quizzes": [],
            "ongoingChats": [],
            "senseiThreads": []
        })
    }

    #[test]
    fn sqlite_pool_enables_wal_and_commits_atomic_bundle_replace() {
        run_async(async {
            let tmp = TempDb::new("wal_commit");
            let pool = setup_test_pool(&tmp.path).await;

            let mode: String = sqlx::query("PRAGMA journal_mode;")
                .fetch_one(&pool)
                .await
                .expect("query journal_mode")
                .get(0);
            assert_eq!(mode.to_lowercase(), "wal");

            let bundle: AccountBundlePayload =
                serde_json::from_value(sample_bundle_json()).expect("parse bundle");
            replace_account_bundle_in_pool(&pool, &bundle)
                .await
                .expect("replace bundle should succeed");

            let level: String = sqlx::query("SELECT jlpt_level FROM user_profile WHERE id = 1")
                .fetch_one(&pool)
                .await
                .expect("read profile")
                .get(0);
            assert_eq!(level, "N4");

            let vocab_count: i64 = sqlx::query("SELECT COUNT(*) FROM vocab_items")
                .fetch_one(&pool)
                .await
                .expect("count vocab")
                .get(0);
            assert_eq!(vocab_count, 1);

            pool.close().await;
        });
    }

    #[test]
    fn replace_account_bundle_rolls_back_completely_on_mid_transaction_error() {
        run_async(async {
            let tmp = TempDb::new("rollback");
            let pool = setup_test_pool(&tmp.path).await;

            // Seed initial valid data
            let initial: AccountBundlePayload =
                serde_json::from_value(sample_bundle_json()).expect("parse initial");
            replace_account_bundle_in_pool(&pool, &initial)
                .await
                .expect("seed initial data");

            // Create a broken bundle that updates user_profile to N1 and inserts a first vocab row,
            // then fails mid-transaction due to duplicate primary key in vocab_items!
            let mut broken_val = sample_bundle_json();
            broken_val["profile"]["jlpt_level"] = json!("N1");
            broken_val["vocabulary"] = json!([
                {
                    "id": "dup-id",
                    "word": "新しい",
                    "reading": "あたらしい",
                    "meaning": "new",
                    "example": "",
                    "source_session": "",
                    "interval": 1,
                    "ease_factor": 2.5,
                    "next_review": "2026-02-01",
                    "times_seen_in_conversation": 0,
                    "times_reviewed": 0
                },
                {
                    "id": "dup-id",
                    "word": "重複",
                    "reading": "ちょうふく",
                    "meaning": "duplicate",
                    "example": "",
                    "source_session": "",
                    "interval": 1,
                    "ease_factor": 2.5,
                    "next_review": "2026-02-01",
                    "times_seen_in_conversation": 0,
                    "times_reviewed": 0
                }
            ]);

            let broken: AccountBundlePayload =
                serde_json::from_value(broken_val).expect("parse broken bundle");
            let err = replace_account_bundle_in_pool(&pool, &broken)
                .await
                .expect_err("duplicate primary key must fail transaction");
            assert!(
                err.contains("dup-id"),
                "error should identify failing item: {err}"
            );

            // Verify COMPLETE rollback: original profile (N4), vocab (v-1), and session (s-1) remain intact!
            let level: String = sqlx::query("SELECT jlpt_level FROM user_profile WHERE id = 1")
                .fetch_one(&pool)
                .await
                .expect("read profile")
                .get(0);
            assert_eq!(
                level, "N4",
                "user_profile update must have been rolled back"
            );

            let vocab_ids: Vec<String> = sqlx::query("SELECT id FROM vocab_items")
                .fetch_all(&pool)
                .await
                .expect("read vocab")
                .into_iter()
                .map(|r| r.get(0))
                .collect();
            assert_eq!(
                vocab_ids,
                vec!["v-1".to_string()],
                "original vocab_items must remain untouched after rollback"
            );

            let session_count: i64 = sqlx::query("SELECT COUNT(*) FROM sessions")
                .fetch_one(&pool)
                .await
                .expect("count sessions")
                .get(0);
            assert_eq!(
                session_count, 1,
                "original sessions must remain untouched after rollback"
            );

            pool.close().await;
        });
    }

    #[test]
    fn replace_account_bundle_restores_legacy_backup_without_repetitions() {
        run_async(async {
            let tmp = TempDb::new("legacy_backup_repetitions");
            let pool = setup_test_pool(&tmp.path).await;

            // Legacy v1.3.9 backup items omit `repetitions`; one modern item includes it explicitly.
            let mut bundle_val = sample_bundle_json();
            bundle_val["vocabulary"] = json!([
                {
                    "id": "legacy-new",
                    "word": "水",
                    "reading": "みず",
                    "meaning": "water",
                    "example": "",
                    "source_session": "",
                    "interval": 1,
                    "ease_factor": 2.5,
                    "next_review": "2026-01-01",
                    "times_seen_in_conversation": 0,
                    "times_reviewed": 0
                },
                {
                    "id": "legacy-learning",
                    "word": "お茶",
                    "reading": "おちゃ",
                    "meaning": "tea",
                    "example": "",
                    "source_session": "",
                    "interval": 3,
                    "ease_factor": 2.4,
                    "next_review": "2026-01-04",
                    "times_seen_in_conversation": 1,
                    "times_reviewed": 1
                },
                {
                    "id": "legacy-mature",
                    "word": "予約",
                    "reading": "よやく",
                    "meaning": "reservation",
                    "example": "",
                    "source_session": "",
                    "interval": 14,
                    "ease_factor": 2.5,
                    "next_review": "2026-01-15",
                    "times_seen_in_conversation": 2,
                    "times_reviewed": 4
                },
                {
                    "id": "modern-explicit",
                    "word": "駅",
                    "reading": "えき",
                    "meaning": "station",
                    "example": "",
                    "source_session": "",
                    "interval": 1,
                    "ease_factor": 2.1,
                    "next_review": "2026-01-02",
                    "times_seen_in_conversation": 0,
                    "times_reviewed": 5,
                    "repetitions": 0
                }
            ]);

            let bundle: AccountBundlePayload =
                serde_json::from_value(bundle_val).expect("parse legacy backup");
            replace_account_bundle_in_pool(&pool, &bundle)
                .await
                .expect("restore legacy backup");

            let rows: Vec<(String, i64)> =
                sqlx::query("SELECT id, repetitions FROM vocab_items ORDER BY id")
                    .fetch_all(&pool)
                    .await
                    .expect("query repetitions")
                    .into_iter()
                    .map(|r| (r.get(0), r.get(1)))
                    .collect();

            assert_eq!(
                rows,
                vec![
                    ("legacy-learning".to_string(), 1),
                    ("legacy-mature".to_string(), 2),
                    ("legacy-new".to_string(), 0),
                    ("modern-explicit".to_string(), 0),
                ]
            );

            pool.close().await;
        });
    }

    #[test]
    fn sql_limit_and_count_queries_work_with_json_extract() {
        run_async(async {
            let tmp = TempDb::new("limit_count_json_extract");
            let pool = setup_test_pool(&tmp.path).await;

            // Insert an older regular scenario session and a newer ongoing-chat session
            sqlx::query(
                "INSERT INTO sessions (id, date, scenario, messages, feedback, duration_seconds, run_mode)
                 VALUES (?1, ?2, ?3, '[]', NULL, 60, 'conversation')",
            )
            .bind("s-scenario")
            .bind("2026-02-01T10:00:00Z")
            .bind(r#"{"id":"cafe-order","title":"Cafe","title_ja":"カフェ"}"#)
            .execute(&pool)
            .await
            .expect("insert scenario session");

            sqlx::query(
                "INSERT INTO sessions (id, date, scenario, messages, feedback, duration_seconds, run_mode)
                 VALUES (?1, ?2, ?3, '[]', NULL, 30, 'conversation')",
            )
            .bind("s-ongoing")
            .bind("2026-02-02T10:00:00Z")
            .bind(r#"{"id":"ongoing-chat:abc","title":"Tanaka","title_ja":"田中"}"#)
            .execute(&pool)
            .await
            .expect("insert ongoing session");

            // Mirrors storage.ts::getLastSession()
            let last_id: Option<String> = sqlx::query(
                "SELECT id FROM sessions
                 WHERE COALESCE(json_extract(scenario, '$.id'), '') NOT LIKE 'ongoing-chat:%'
                 ORDER BY date DESC
                 LIMIT 1",
            )
            .fetch_optional(&pool)
            .await
            .expect("query last scenario session")
            .map(|row| row.get(0));
            assert_eq!(last_id.as_deref(), Some("s-scenario"));

            // Mirrors storage.ts::getSenseiAccountSummaryData()
            let total_sessions: i64 = sqlx::query("SELECT COUNT(*) FROM sessions")
                .fetch_one(&pool)
                .await
                .expect("count sessions")
                .get(0);
            assert_eq!(total_sessions, 2);

            let recent_dates: Vec<String> =
                sqlx::query("SELECT date FROM sessions ORDER BY date DESC LIMIT 3")
                    .fetch_all(&pool)
                    .await
                    .expect("recent sessions")
                    .into_iter()
                    .map(|r| r.get(0))
                    .collect();
            assert_eq!(
                recent_dates,
                vec![
                    "2026-02-02T10:00:00Z".to_string(),
                    "2026-02-01T10:00:00Z".to_string(),
                ]
            );

            pool.close().await;
        });
    }

    #[test]
    fn legacy_quiz_rows_are_tolerated_ignored_on_restore_and_cleared_by_clear_all_data() {
        run_async(async {
            let tmp = TempDb::new("legacy_quiz_compat");
            let pool = setup_test_pool(&tmp.path).await;

            // (1) Simulate an existing user DB that still has rows in the retired `quizzes` table
            sqlx::query(
                r#"INSERT INTO quizzes (id, created_at, updated_at, quiz_json)
                   VALUES ('legacy-q1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '{"id":"legacy-q1","title":"Old N5"}')"#,
            )
            .execute(&pool)
            .await
            .expect("seed legacy quiz row");

            let before_clear: i64 = sqlx::query("SELECT COUNT(*) FROM quizzes")
                .fetch_one(&pool)
                .await
                .expect("count before clear")
                .get(0);
            assert_eq!(before_clear, 1);

            // (5) Clear All Data still wipes legacy rows from `quizzes` without dropping the table
            clear_all_data_in_pool(&pool)
                .await
                .expect("clear all data should succeed");
            let after_clear: i64 = sqlx::query("SELECT COUNT(*) FROM quizzes")
                .fetch_one(&pool)
                .await
                .expect("count after clear")
                .get(0);
            assert_eq!(after_clear, 0);

            // (3) Restoring a legacy backup JSON containing `quizzes` succeeds and ignores them
            let mut bundle_val = sample_bundle_json();
            bundle_val["quizzes"] = serde_json::json!([
                {
                    "id": "legacy-q2",
                    "title": "N5 Old Quiz",
                    "createdAt": "2026-01-02T00:00:00Z",
                    "updatedAt": "2026-01-02T00:00:00Z",
                    "questions": []
                }
            ]);
            let legacy_bundle: AccountBundlePayload =
                serde_json::from_value(bundle_val).expect("deserialize legacy bundle with quizzes");

            replace_account_bundle_in_pool(&pool, &legacy_bundle)
                .await
                .expect("restore legacy bundle with quizzes should succeed");

            let after_restore: i64 = sqlx::query("SELECT COUNT(*) FROM quizzes")
                .fetch_one(&pool)
                .await
                .expect("count after restore")
                .get(0);
            assert_eq!(after_restore, 0);

            pool.close().await;
        });
    }

    #[test]
    fn replace_account_bundle_clears_stale_dict_gloss_cache() {
        run_async(async {
            let tmp = TempDb::new("clear_gloss_cache_on_restore");
            let pool = setup_test_pool(&tmp.path).await;

            sqlx::query(
                r#"INSERT INTO dict_gloss_cache (entry_id, language, model, glosses_json, updated_at)
                   VALUES ('12345', 'es', 'test-model', '["agua"]', '2026-01-01T00:00:00Z')"#,
            )
            .execute(&pool)
            .await
            .expect("seed dict_gloss_cache");

            let before: i64 = sqlx::query("SELECT COUNT(*) FROM dict_gloss_cache")
                .fetch_one(&pool)
                .await
                .expect("count before")
                .get(0);
            assert_eq!(before, 1);

            let bundle: AccountBundlePayload =
                serde_json::from_value(sample_bundle_json()).expect("parse bundle");
            replace_account_bundle_in_pool(&pool, &bundle)
                .await
                .expect("restore should succeed");

            let after: i64 = sqlx::query("SELECT COUNT(*) FROM dict_gloss_cache")
                .fetch_one(&pool)
                .await
                .expect("count after")
                .get(0);
            assert_eq!(
                after, 0,
                "replace_account_bundle must clear stale dict_gloss_cache entries"
            );

            pool.close().await;
        });
    }
}
