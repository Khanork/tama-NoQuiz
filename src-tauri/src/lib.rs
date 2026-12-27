mod db;
pub mod downloads;
pub mod japanese;
pub mod reazon;
mod secrets;
mod tts_manager;
mod voice_debug;
mod voice_session;
pub mod whisper;

#[cfg(desktop)]
use tauri::menu::Menu;
#[cfg(target_os = "macos")]
use tauri::menu::{
    AboutMetadataBuilder, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID,
};
use tauri::Manager;
use tauri_plugin_sql::{Migration, MigrationKind};
use tts_manager::TTSProcessState;
use voice_debug::VoiceDebugState;
use voice_session::VoiceSessionState;
use whisper::WhisperModelState;

fn db_migrations() -> Vec<Migration> {
    vec![
        Migration {
            version: 1,
            description: "Initial schema",
            sql: r#"
CREATE TABLE IF NOT EXISTS user_profile (
  id INTEGER PRIMARY KEY DEFAULT 1,
  jlpt_level TEXT NOT NULL DEFAULT 'N5',
  auto_adjust_level INTEGER NOT NULL DEFAULT 0,
  estimated_level TEXT NOT NULL DEFAULT 'beginner',
  response_length TEXT NOT NULL DEFAULT 'natural',
  interests TEXT NOT NULL DEFAULT '[]',
  topics_covered TEXT NOT NULL DEFAULT '[]',
  recent_struggles TEXT NOT NULL DEFAULT '[]',
  total_sessions INTEGER NOT NULL DEFAULT 0,
  voicevox_speaker_id INTEGER,
  voicevox_speaker_name TEXT
);

INSERT OR IGNORE INTO user_profile (id) VALUES (1);

CREATE TABLE IF NOT EXISTS vocab_items (
  id TEXT PRIMARY KEY,
  word TEXT NOT NULL,
  reading TEXT NOT NULL,
  meaning TEXT NOT NULL,
  example TEXT NOT NULL DEFAULT '',
  source_session TEXT NOT NULL DEFAULT '',
  interval_days REAL NOT NULL DEFAULT 1,
  ease_factor REAL NOT NULL DEFAULT 2.5,
  next_review TEXT NOT NULL,
  times_seen_in_conversation INTEGER NOT NULL DEFAULT 0,
  times_reviewed INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  scenario TEXT NOT NULL,
  messages TEXT NOT NULL,
  feedback TEXT,
  duration_seconds INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS custom_scenarios (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  title_ja TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  setting TEXT NOT NULL DEFAULT '',
  character_role TEXT NOT NULL DEFAULT '',
  objectives TEXT NOT NULL DEFAULT '[]',
  custom_prompt TEXT
);

CREATE TABLE IF NOT EXISTS ongoing_chats (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  persona TEXT NOT NULL DEFAULT '',
  messages TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  total_messages INTEGER NOT NULL DEFAULT 0,
  last_feedback_at_total INTEGER NOT NULL DEFAULT 0
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "Add optional user context fields",
            sql: r#"
ALTER TABLE user_profile ADD COLUMN user_name TEXT;
ALTER TABLE user_profile ADD COLUMN age INTEGER;
ALTER TABLE user_profile ADD COLUMN about_you TEXT;
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "Add flashcard vocab conversation toggle",
            sql: r#"
ALTER TABLE user_profile ADD COLUMN include_flashcard_vocab_in_conversations INTEGER NOT NULL DEFAULT 1;
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "Add persistent sensei thread storage",
            sql: r#"
CREATE TABLE IF NOT EXISTS sensei_threads (
  id TEXT PRIMARY KEY,
  messages TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL,
  total_messages INTEGER NOT NULL DEFAULT 0
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "Add persistent shadow script storage",
            sql: r#"
CREATE TABLE IF NOT EXISTS shadow_scripts (
  id TEXT PRIMARY KEY,
  scenario_id TEXT NOT NULL UNIQUE,
  generated_at TEXT NOT NULL,
  turns TEXT NOT NULL DEFAULT '[]',
  focus_phrases TEXT NOT NULL DEFAULT '[]'
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "Add persistent flashcard review history",
            sql: r#"
CREATE TABLE IF NOT EXISTS flashcard_review_sessions (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  results TEXT NOT NULL DEFAULT '[]'
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "Add session run mode",
            sql: r#"
ALTER TABLE sessions ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'conversation';
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "Add persistent daily study plans",
            sql: r#"
CREATE TABLE IF NOT EXISTS study_plans (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL UNIQUE,
  generated_at TEXT NOT NULL,
  plan_json TEXT NOT NULL
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 9,
            description: "Add persistent Sensei quizzes",
            sql: r#"
CREATE TABLE IF NOT EXISTS quizzes (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  quiz_json TEXT NOT NULL
);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 10,
            description: "Add SQLite indexes for common queries",
            sql: r#"
CREATE INDEX IF NOT EXISTS idx_vocab_items_next_review ON vocab_items(next_review);
CREATE INDEX IF NOT EXISTS idx_vocab_items_word ON vocab_items(word);
CREATE INDEX IF NOT EXISTS idx_sessions_date ON sessions(date DESC);
CREATE INDEX IF NOT EXISTS idx_flashcard_review_sessions_date ON flashcard_review_sessions(date DESC);
CREATE INDEX IF NOT EXISTS idx_ongoing_chats_last_active_at ON ongoing_chats(last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_sensei_threads_last_active_at ON sensei_threads(last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_quizzes_updated_at ON quizzes(updated_at DESC);
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 11,
            description: "Add consecutive repetitions tracking for SRS vocab items",
            sql: r#"
ALTER TABLE vocab_items ADD COLUMN repetitions INTEGER NOT NULL DEFAULT 0;
UPDATE vocab_items
SET repetitions = CASE
  WHEN interval_days >= 6 THEN 2
  WHEN times_reviewed > 0 THEN 1
  ELSE 0
END
WHERE repetitions = 0;
        "#,
            kind: MigrationKind::Up,
        },
        Migration {
            version: 12,
            description: "Add dictionary gloss translation cache keyed by entry_id, language, and model",
            sql: r#"
CREATE TABLE IF NOT EXISTS dict_gloss_cache (
  entry_id TEXT NOT NULL,
  language TEXT NOT NULL,
  model TEXT NOT NULL,
  glosses_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entry_id, language, model)
);
        "#,
            kind: MigrationKind::Up,
        },
    ]
}

#[cfg(desktop)]
fn build_app_menu<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) -> tauri::Result<Menu<R>> {
    #[cfg(target_os = "macos")]
    {
        let pkg_info = app_handle.package_info();
        let app_name = "Tama";
        let about_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")).ok();
        let about_metadata = AboutMetadataBuilder::new()
            .name(Some(app_name))
            .version(Some(pkg_info.version.to_string()))
            .short_version(None::<String>)
            .icon(about_icon)
            .build();

        let window_menu = Submenu::with_id_and_items(
            app_handle,
            WINDOW_SUBMENU_ID,
            "Window",
            true,
            &[
                &PredefinedMenuItem::minimize(app_handle, None)?,
                &PredefinedMenuItem::maximize(app_handle, None)?,
                &PredefinedMenuItem::separator(app_handle)?,
                &PredefinedMenuItem::close_window(app_handle, None)?,
            ],
        )?;

        let help_menu = Submenu::with_id_and_items(app_handle, HELP_SUBMENU_ID, "Help", true, &[])?;

        Menu::with_items(
            app_handle,
            &[
                &Submenu::with_items(
                    app_handle,
                    app_name,
                    true,
                    &[
                        &PredefinedMenuItem::about(
                            app_handle,
                            Some("About Tama"),
                            Some(about_metadata),
                        )?,
                        &PredefinedMenuItem::separator(app_handle)?,
                        &PredefinedMenuItem::services(app_handle, None)?,
                        &PredefinedMenuItem::separator(app_handle)?,
                        &PredefinedMenuItem::hide(app_handle, None)?,
                        &PredefinedMenuItem::hide_others(app_handle, None)?,
                        &PredefinedMenuItem::separator(app_handle)?,
                        &PredefinedMenuItem::quit(app_handle, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app_handle,
                    "File",
                    true,
                    &[&PredefinedMenuItem::close_window(app_handle, None)?],
                )?,
                &Submenu::with_items(
                    app_handle,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app_handle, None)?,
                        &PredefinedMenuItem::redo(app_handle, None)?,
                        &PredefinedMenuItem::separator(app_handle)?,
                        &PredefinedMenuItem::cut(app_handle, None)?,
                        &PredefinedMenuItem::copy(app_handle, None)?,
                        &PredefinedMenuItem::paste(app_handle, None)?,
                        &PredefinedMenuItem::select_all(app_handle, None)?,
                    ],
                )?,
                &Submenu::with_items(
                    app_handle,
                    "View",
                    true,
                    &[&PredefinedMenuItem::fullscreen(app_handle, None)?],
                )?,
                &window_menu,
                &help_menu,
            ],
        )
    }

    #[cfg(not(target_os = "macos"))]
    {
        Menu::default(app_handle)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .menu(build_app_menu)
        .manage(WhisperModelState::new())
        .manage(TTSProcessState::new())
        .manage(VoiceSessionState::new())
        .manage(VoiceDebugState::new())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:tama.db", db_migrations())
                .build(),
        )
        .setup(|app| {
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(if cfg!(debug_assertions) {
                        log::LevelFilter::Info
                    } else {
                        log::LevelFilter::Warn
                    })
                    .max_file_size(2_000_000)
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(2))
                    .build(),
            )?;

            // Clean up any leftover temporary voice debug files from a previous crashed run.
            voice_debug::cleanup_on_startup(app.handle());

            // Enable SQLite WAL mode before the WebView opens the DB pool to avoid startup races.
            tauri::async_runtime::block_on(db::ensure_wal_mode(app.handle()));

            // Auto-load Whisper model and auto-start VOICEVOX concurrently in the background.
            let whisper_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let whisper_state = whisper_handle.state::<WhisperModelState>();
                whisper::auto_load_if_downloaded(&whisper_handle, &whisper_state).await;
            });

            let voicevox_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tts_manager::auto_start_voicevox(&voicevox_handle).await;
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            whisper::get_whisper_model_status,
            whisper::list_whisper_models,
            whisper::set_whisper_model,
            whisper::set_whisper_cpu_threads,
            whisper::load_whisper_model,
            whisper::cancel_whisper_download,
            whisper::transcribe_audio,
            whisper::get_whisper_diagnostics,
            whisper::clear_whisper_diagnostics,
            whisper::delete_whisper_model,
            tts_manager::voicevox_status,
            tts_manager::start_voicevox,
            tts_manager::stop_voicevox,
            tts_manager::set_voicevox_cpu_threads,
            tts_manager::download_voicevox,
            tts_manager::cancel_voicevox_download,
            tts_manager::sbv2_status,
            tts_manager::start_sbv2,
            tts_manager::stop_sbv2,
            voice_session::start_voice_session,
            voice_session::stop_voice_session,
            voice_session::pause_voice_session,
            voice_session::resume_voice_session,
            voice_session::begin_push_to_talk,
            voice_session::end_push_to_talk,
            voice_session::set_voice_initial_prompt,
            voice_session::list_audio_input_devices,
            voice_session::get_selected_audio_input_device,
            voice_session::set_selected_audio_input_device,
            voice_session::start_mic_monitor,
            voice_session::stop_mic_monitor,
            voice_debug::get_voice_debug_status,
            voice_debug::set_voice_debug_mode,
            voice_debug::update_voice_debug_expected_text,
            voice_debug::read_voice_debug_sample_wav_base64,
            voice_debug::delete_voice_debug_sample,
            voice_debug::clear_voice_debug_samples,
            voice_debug::start_debug_sample_recording,
            voice_debug::stop_debug_sample_recording,
            db::replace_account_bundle,
            db::clear_all_data,
            db::migrate_legacy_local_storage_entry,
            secrets::get_all_secrets,
            secrets::get_secret,
            secrets::set_secret,
            secrets::delete_secret,
            secrets::clear_all_secrets,
            japanese::analyze_japanese_text,
            japanese::japanese_to_hiragana,
            japanese::lookup_japanese_dictionary,
            japanese::lookup_sentence_pitch_accents,
            japanese::get_dictionary_metadata,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                eprintln!("[tama] Application exiting, cleaning up...");

                let voice_state = app_handle.state::<VoiceSessionState>();
                voice_state.shutdown();

                let voice_debug_state = app_handle.state::<VoiceDebugState>();
                voice_debug_state.shutdown_and_wipe(app_handle);

                let tts_state = app_handle.state::<TTSProcessState>();
                tts_manager::shutdown(&tts_state);

                eprintln!("[tama] Cleanup complete");
            }
        });
}
