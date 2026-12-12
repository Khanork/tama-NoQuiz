use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

pub const DEFAULT_MODEL_ID: &str = "small";
const SELECTED_MODEL_FILE: &str = "selected_model.txt";
const MAX_DIAGNOSTIC_ENTRIES: usize = 25;
const MAX_INITIAL_PROMPT_CHARS: usize = 240;

#[derive(Clone, Copy, Debug)]
pub struct WhisperModelSpec {
    pub id: &'static str,
    pub label: &'static str,
    pub filename: &'static str,
    pub url: &'static str,
    pub approx_size_mb: u32,
}

pub const WHISPER_MODEL_CATALOG: &[WhisperModelSpec] = &[
    WhisperModelSpec {
        id: "base",
        label: "Base (~142 MB)",
        filename: "ggml-base.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        approx_size_mb: 142,
    },
    WhisperModelSpec {
        id: "small-q5_1",
        label: "Small Q5_1 (~182 MB)",
        filename: "ggml-small-q5_1.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
        approx_size_mb: 182,
    },
    WhisperModelSpec {
        id: "small",
        label: "Small (~466 MB)",
        filename: "ggml-small.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        approx_size_mb: 466,
    },
    WhisperModelSpec {
        id: "large-v3-turbo-q5_0",
        label: "Large v3 Turbo Q5_0 (~547 MB)",
        filename: "ggml-large-v3-turbo-q5_0.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
        approx_size_mb: 547,
    },
];

pub fn find_model_spec(id: &str) -> Option<&'static WhisperModelSpec> {
    WHISPER_MODEL_CATALOG.iter().find(|spec| spec.id == id)
}

fn default_model_spec() -> &'static WhisperModelSpec {
    find_model_spec(DEFAULT_MODEL_ID).expect("default whisper model must exist in catalog")
}

#[derive(Clone, Debug)]
struct LoadedModelMeta {
    model_id: String,
    backend: String,
}

struct LoadedWhisper {
    model_id: String,
    backend: String,
    _context: WhisperContext,
    state: WhisperState,
}

pub struct WhisperModelState {
    engine: Arc<tokio::sync::Mutex<Option<LoadedWhisper>>>,
    loaded_meta: Mutex<Option<LoadedModelMeta>>,
    pub is_downloading: AtomicBool,
    diagnostics: Mutex<VecDeque<WhisperDiagnosticEntry>>,
}

impl WhisperModelState {
    pub fn new() -> Self {
        Self {
            engine: Arc::new(tokio::sync::Mutex::new(None)),
            loaded_meta: Mutex::new(None),
            is_downloading: AtomicBool::new(false),
            diagnostics: Mutex::new(VecDeque::new()),
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded_meta
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    fn loaded_meta(&self) -> Option<LoadedModelMeta> {
        self.loaded_meta
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn set_loaded_meta(&self, meta: Option<LoadedModelMeta>) {
        let mut guard = self.loaded_meta.lock().unwrap_or_else(|e| e.into_inner());
        *guard = meta;
    }

    fn record_diagnostic(&self, entry: WhisperDiagnosticEntry) {
        let mut diagnostics = self.diagnostics.lock().unwrap_or_else(|e| e.into_inner());
        diagnostics.push_front(entry);
        diagnostics.truncate(MAX_DIAGNOSTIC_ENTRIES);
    }
}

#[derive(Clone, Serialize)]
pub struct ModelStatus {
    pub loaded: bool,
    pub model_exists: bool,
    pub model_path: String,
    pub model_size_bytes: u64,
    pub is_downloading: bool,
    pub selected_model_id: String,
    pub loaded_model_id: Option<String>,
    pub backend: String,
    pub vulkan_compiled: bool,
}

#[derive(Clone, Serialize)]
pub struct WhisperModelInfo {
    pub id: String,
    pub label: String,
    pub filename: String,
    pub approx_size_mb: u32,
    pub exists: bool,
    pub size_bytes: u64,
    pub selected: bool,
    pub loaded: bool,
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    downloaded: u64,
    total: u64,
    percent: u32,
    model_id: String,
}

#[derive(Clone, Serialize)]
pub struct WhisperDiagnosticEntry {
    pub timestamp_ms: u64,
    pub audio_duration_ms: u64,
    pub processing_duration_ms: u64,
    pub thread_count: i32,
    pub logical_processor_count: usize,
    pub backend: String,
    pub language: String,
    pub status: String,
    pub error: Option<String>,
}

fn logical_processor_count() -> usize {
    std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(4)
}

fn adaptive_thread_count_for(logical_processors: usize) -> i32 {
    let logical_processors = logical_processors.max(1);
    if logical_processors <= 4 {
        return logical_processors as i32;
    }

    // Use roughly 75% of the machine while leaving capacity for the UI, audio,
    // TTS, and the operating system. Beyond 12 threads, Whisper tends to see
    // diminishing returns from CPU parallelism.
    ((logical_processors * 3 + 3) / 4).clamp(4, 12) as i32
}

fn vulkan_compiled() -> bool {
    cfg!(all(not(target_os = "macos"), feature = "vulkan"))
}

fn default_backend_label() -> &'static str {
    if cfg!(target_os = "macos") {
        "Metal"
    } else if vulkan_compiled() {
        "Vulkan"
    } else {
        "CPU"
    }
}

fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data dir: {e}"))?;
    Ok(data_dir.join("models"))
}

fn selected_model_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(models_dir(app)?.join(SELECTED_MODEL_FILE))
}

fn read_selected_model_spec(app: &AppHandle) -> &'static WhisperModelSpec {
    if let Ok(file_path) = selected_model_file(app) {
        if let Ok(raw) = std::fs::read_to_string(file_path) {
            if let Some(spec) = find_model_spec(raw.trim()) {
                return spec;
            }
        }
    }
    default_model_spec()
}

fn write_selected_model_id(app: &AppHandle, model_id: &str) -> Result<(), String> {
    let dir = models_dir(app)?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create models dir: {e}"))?;
    std::fs::write(dir.join(SELECTED_MODEL_FILE), model_id)
        .map_err(|e| format!("Failed to save selected Whisper model: {e}"))
}

fn model_path_for(app: &AppHandle, spec: &WhisperModelSpec) -> Result<PathBuf, String> {
    Ok(models_dir(app)?.join(spec.filename))
}

fn resolve_target_spec(
    app: &AppHandle,
    model_id: Option<String>,
) -> Result<&'static WhisperModelSpec, String> {
    match model_id {
        Some(id) => find_model_spec(id.trim())
            .ok_or_else(|| format!("Unknown Whisper model id: {}", id.trim())),
        None => Ok(read_selected_model_spec(app)),
    }
}

/// Create a `WhisperContext` and pre-allocate a reusable `WhisperState`.
/// On macOS uses Metal (with CPU fallback); on Windows/Linux defaults to CPU
/// and enables Vulkan with CPU fallback only when compiled with `--features vulkan`.
fn load_whisper_bundle(path: &Path, model_id: &str) -> Result<LoadedWhisper, String> {
    let path_str = path
        .to_str()
        .ok_or_else(|| "Invalid Whisper model path".to_string())?;

    let (context, backend) = {
        #[cfg(target_os = "macos")]
        {
            let mut gpu_params = WhisperContextParameters::default();
            gpu_params.use_gpu(true);
            match WhisperContext::new_with_params(path_str, gpu_params) {
                Ok(ctx) => (ctx, "Metal".to_string()),
                Err(err) => {
                    log::warn!("Whisper Metal init failed ({err}), falling back to CPU");
                    let mut cpu_params = WhisperContextParameters::default();
                    cpu_params.use_gpu(false);
                    let ctx = WhisperContext::new_with_params(path_str, cpu_params)
                        .map_err(|e| format!("Failed to load model: {e}"))?;
                    (ctx, "CPU".to_string())
                }
            }
        }

        #[cfg(all(not(target_os = "macos"), feature = "vulkan"))]
        {
            let mut gpu_params = WhisperContextParameters::default();
            gpu_params.use_gpu(true);
            match WhisperContext::new_with_params(path_str, gpu_params) {
                Ok(ctx) => (ctx, "Vulkan".to_string()),
                Err(err) => {
                    log::warn!("Whisper Vulkan init failed ({err}), falling back to CPU");
                    let mut cpu_params = WhisperContextParameters::default();
                    cpu_params.use_gpu(false);
                    let ctx = WhisperContext::new_with_params(path_str, cpu_params)
                        .map_err(|e| format!("Failed to load model: {e}"))?;
                    (ctx, "CPU".to_string())
                }
            }
        }

        #[cfg(all(not(target_os = "macos"), not(feature = "vulkan")))]
        {
            let mut cpu_params = WhisperContextParameters::default();
            cpu_params.use_gpu(false);
            let ctx = WhisperContext::new_with_params(path_str, cpu_params)
                .map_err(|e| format!("Failed to load model: {e}"))?;
            (ctx, "CPU".to_string())
        }
    };

    let state = context
        .create_state()
        .map_err(|e| format!("Failed to create reusable whisper state: {e}"))?;

    Ok(LoadedWhisper {
        model_id: model_id.to_string(),
        backend,
        _context: context,
        state,
    })
}

/// Automatically load the selected Whisper model at startup if it's already downloaded.
pub async fn auto_load_if_downloaded(app: &AppHandle, state: &WhisperModelState) {
    if state.is_loaded() {
        return;
    }

    let spec = read_selected_model_spec(app);
    let path = match model_path_for(app, spec) {
        Ok(p) => p,
        Err(_) => return,
    };

    if !path.exists() {
        log::info!(
            "Whisper model '{}' not downloaded yet, skipping auto-load",
            spec.id
        );
        return;
    }

    log::info!(
        "Auto-loading Whisper model '{}' from {}",
        spec.id,
        path.display()
    );

    let path_clone = path.clone();
    let model_id = spec.id.to_string();
    let bundle = match tokio::task::spawn_blocking(move || {
        load_whisper_bundle(&path_clone, &model_id)
    })
    .await
    {
        Ok(Ok(bundle)) => bundle,
        Ok(Err(e)) => {
            log::warn!("Failed to auto-load Whisper model: {e}");
            return;
        }
        Err(e) => {
            log::warn!("Whisper auto-load task failed: {e}");
            return;
        }
    };

    let meta = LoadedModelMeta {
        model_id: bundle.model_id.clone(),
        backend: bundle.backend.clone(),
    };
    {
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = Some(bundle);
    }
    state.set_loaded_meta(Some(meta.clone()));
    log::info!(
        "Whisper model '{}' auto-loaded successfully (backend={})",
        meta.model_id,
        meta.backend
    );
}

fn build_model_status(app: &AppHandle, state: &WhisperModelState) -> Result<ModelStatus, String> {
    let spec = read_selected_model_spec(app);
    let path = model_path_for(app, spec)?;
    let exists = path.exists();
    let size = if exists {
        std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    let meta = state.loaded_meta();
    let loaded_matches_selected = meta
        .as_ref()
        .map(|m| m.model_id == spec.id)
        .unwrap_or(false);

    Ok(ModelStatus {
        loaded: loaded_matches_selected,
        model_exists: exists,
        model_path: path.to_string_lossy().to_string(),
        model_size_bytes: size,
        is_downloading: state.is_downloading.load(Ordering::Relaxed),
        selected_model_id: spec.id.to_string(),
        loaded_model_id: meta.as_ref().map(|m| m.model_id.clone()),
        backend: meta
            .map(|m| m.backend)
            .unwrap_or_else(|| default_backend_label().to_string()),
        vulkan_compiled: vulkan_compiled(),
    })
}

#[tauri::command]
pub async fn get_whisper_model_status(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
) -> Result<ModelStatus, String> {
    build_model_status(&app, &state)
}

#[tauri::command]
pub async fn list_whisper_models(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
) -> Result<Vec<WhisperModelInfo>, String> {
    let dir = models_dir(&app)?;
    let selected = read_selected_model_spec(&app);
    let loaded_id = state.loaded_meta().map(|m| m.model_id);

    let items = WHISPER_MODEL_CATALOG
        .iter()
        .map(|spec| {
            let path = dir.join(spec.filename);
            let exists = path.exists();
            let size_bytes = if exists {
                std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0)
            } else {
                0
            };
            WhisperModelInfo {
                id: spec.id.to_string(),
                label: spec.label.to_string(),
                filename: spec.filename.to_string(),
                approx_size_mb: spec.approx_size_mb,
                exists,
                size_bytes,
                selected: spec.id == selected.id,
                loaded: loaded_id.as_deref() == Some(spec.id),
            }
        })
        .collect();

    Ok(items)
}

#[tauri::command]
pub async fn set_whisper_model(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
    model_id: String,
    auto_load: Option<bool>,
) -> Result<ModelStatus, String> {
    let spec = find_model_spec(model_id.trim())
        .ok_or_else(|| format!("Unknown Whisper model id: {}", model_id.trim()))?;

    write_selected_model_id(&app, spec.id)?;

    let currently_loaded = state.loaded_meta();
    let needs_unload = currently_loaded
        .as_ref()
        .map(|m| m.model_id != spec.id)
        .unwrap_or(false);

    if needs_unload {
        state.set_loaded_meta(None);
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = None;
        log::info!("Unloaded previous Whisper model before switching to '{}'", spec.id);
    }

    if auto_load.unwrap_or(true) {
        let path = model_path_for(&app, spec)?;
        if path.exists()
            && state
                .loaded_meta()
                .as_ref()
                .map(|m| m.model_id.as_str())
                != Some(spec.id)
        {
            let path_clone = path.clone();
            let target_id = spec.id.to_string();
            let bundle = tokio::task::spawn_blocking(move || {
                load_whisper_bundle(&path_clone, &target_id)
            })
            .await
            .map_err(|e| format!("Task join error: {e}"))??;

            let meta = LoadedModelMeta {
                model_id: bundle.model_id.clone(),
                backend: bundle.backend.clone(),
            };
            {
                let mut engine_guard = state.engine.lock().await;
                *engine_guard = Some(bundle);
            }
            state.set_loaded_meta(Some(meta));
            log::info!("Loaded switched Whisper model '{}'", spec.id);
        }
    }

    build_model_status(&app, &state)
}

#[tauri::command]
pub async fn load_whisper_model(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
    model_id: Option<String>,
) -> Result<(), String> {
    let spec = resolve_target_spec(&app, model_id)?;

    if read_selected_model_spec(&app).id != spec.id {
        write_selected_model_id(&app, spec.id)?;
    }

    if let Some(meta) = state.loaded_meta() {
        if meta.model_id == spec.id {
            log::info!("Whisper model '{}' already loaded", spec.id);
            return Ok(());
        }
    }

    let path = model_path_for(&app, spec)?;

    if !path.exists() {
        download_model(&app, &state, spec).await?;
    }

    let path_clone = path.clone();
    let target_id = spec.id.to_string();
    let bundle = tokio::task::spawn_blocking(move || {
        log::info!(
            "Loading whisper model '{}' from {}",
            target_id,
            path_clone.display()
        );
        load_whisper_bundle(&path_clone, &target_id)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))??;

    let meta = LoadedModelMeta {
        model_id: bundle.model_id.clone(),
        backend: bundle.backend.clone(),
    };
    {
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = Some(bundle);
    }
    state.set_loaded_meta(Some(meta.clone()));
    log::info!(
        "Whisper model '{}' loaded successfully (backend={})",
        meta.model_id,
        meta.backend
    );

    Ok(())
}

async fn download_model(
    app: &AppHandle,
    state: &WhisperModelState,
    spec: &WhisperModelSpec,
) -> Result<(), String> {
    if state
        .is_downloading
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::Relaxed)
        .is_err()
    {
        return Err("Download already in progress".to_string());
    }

    let result = download_model_inner(app, spec).await;
    state.is_downloading.store(false, Ordering::Relaxed);
    result
}

async fn download_model_inner(
    app: &AppHandle,
    spec: &WhisperModelSpec,
) -> Result<(), String> {
    use futures_util::StreamExt;
    use tokio::io::AsyncWriteExt;

    let dir = models_dir(app)?;
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("Failed to create models dir: {e}"))?;

    let dest = dir.join(spec.filename);
    let partial = dir.join(format!("{}.partial", spec.filename));

    log::info!("Downloading whisper model '{}' from {}", spec.id, spec.url);

    let client = reqwest::Client::new();
    let response = client
        .get(spec.url)
        .send()
        .await
        .map_err(|e| format!("Download request failed: {e}"))?;

    if !response.status().is_success() {
        return Err(format!(
            "Download failed with status: {}",
            response.status()
        ));
    }

    let total = response.content_length().unwrap_or(0);
    let mut stream = response.bytes_stream();
    let mut file = tokio::fs::File::create(&partial)
        .await
        .map_err(|e| format!("Failed to create file: {e}"))?;

    let mut downloaded: u64 = 0;
    let mut last_emit_percent: u32 = 0;

    let stream_res: Result<(), String> = async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("Download stream error: {e}"))?;
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("Write error: {e}"))?;
            downloaded += chunk.len() as u64;

            let percent = if total > 0 {
                (downloaded as f64 / total as f64 * 100.0) as u32
            } else {
                0
            };

            if percent != last_emit_percent {
                last_emit_percent = percent;
                let _ = app.emit(
                    "whisper-download-progress",
                    DownloadProgress {
                        downloaded,
                        total,
                        percent,
                        model_id: spec.id.to_string(),
                    },
                );
            }
        }
        file.flush()
            .await
            .map_err(|e| format!("Flush error: {e}"))?;
        Ok(())
    }
    .await;

    if let Err(err) = stream_res {
        drop(file);
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(err);
    }

    drop(file);
    tokio::fs::rename(&partial, &dest)
        .await
        .map_err(|e| format!("Failed to rename downloaded file: {e}"))?;

    log::info!(
        "Whisper model '{}' downloaded: {} bytes",
        spec.id,
        downloaded
    );
    Ok(())
}

/// Sanitize the optional initial prompt passed to Whisper (trim and bound length).
pub fn normalize_initial_prompt(prompt: Option<&str>) -> Option<String> {
    let trimmed = prompt?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let bounded: String = collapsed.chars().take(MAX_INITIAL_PROMPT_CHARS).collect();
    Some(bounded)
}

fn strip_bracketed_non_speech(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if matches!(ch, '♪' | '♫' | '♬' | '🎵') {
            i += 1;
            continue;
        }
        let close = match ch {
            '[' => Some(']'),
            '(' => Some(')'),
            '（' => Some('）'),
            '【' => Some('】'),
            _ => None,
        };
        if let Some(close_ch) = close {
            if let Some(end_rel) = chars[i + 1..].iter().position(|&c| c == close_ch) {
                let inner: String = chars[i + 1..i + 1 + end_rel].iter().collect();
                let inner_trim = inner.trim();
                let inner_lower = inner_trim.to_ascii_lowercase();
                let is_non_speech_tag = matches!(
                    inner_trim,
                    "音楽"
                        | "拍手"
                        | "無音"
                        | "歓声"
                        | "効果音"
                        | "笑い"
                        | "笑い声"
                        | "咳"
                        | "ため息"
                        | "BGM"
                        | "SE"
                ) || matches!(
                    inner_lower.as_str(),
                    "music"
                        | "applause"
                        | "silence"
                        | "blank_audio"
                        | "blank audio"
                        | "bgm"
                        | "laughter"
                        | "inaudible"
                        | "no speech"
                );
                if is_non_speech_tag {
                    i += end_rel + 2;
                    continue;
                }
            }
        }
        out.push(ch);
        i += 1;
    }
    out
}

fn strip_edge_punctuation(text: &str) -> &str {
    text.trim_matches(|c: char| {
        c.is_whitespace()
            || matches!(
                c,
                '。' | '、' | '！' | '？' | '!' | '?' | '.' | ',' | '…' | '・' | '-' | 'ー' | '〜' | '~'
            )
    })
}

fn is_known_hallucination_phrase(text: &str) -> bool {
    let core = strip_edge_punctuation(text);
    if core.is_empty() {
        return true;
    }
    let compact: String = core.chars().filter(|c| !c.is_whitespace()).collect();
    let lower = core.to_ascii_lowercase();

    // Unambiguous broadcast / YouTube / subtitle-ending Whisper hallucinations
    // (intentionally avoids filtering normal conversational greetings such as
    // "ありがとうございました", "お疲れ様でした", or "よろしくお願いします").
    const JA_EXACT_HALLUCINATIONS: &[&str] = &[
        "ご視聴ありがとうございました",
        "ご視聴ありがとうございます",
        "ご視聴いただきありがとうございました",
        "ご視聴いただきありがとうございます",
        "最後までご視聴ありがとうございました",
        "最後までご視聴ありがとうございます",
        "ご覧いただきありがとうございました",
        "ご覧いただきありがとうございます",
        "チャンネル登録よろしくお願いします",
        "チャンネル登録お願いします",
        "チャンネル登録と高評価よろしくお願いします",
        "チャンネル登録、高評価よろしくお願いします",
        "高評価よろしくお願いします",
        "字幕",
        "字幕作成",
        "日本語字幕",
        "翻訳",
        "mbcニュース",
        "nhkニュース",
        "おわり",
    ];

    if JA_EXACT_HALLUCINATIONS
        .iter()
        .any(|phrase| compact.eq_ignore_ascii_case(phrase))
    {
        return true;
    }

    if compact.contains("ご視聴ありがとう")
        || compact.contains("チャンネル登録")
        || compact.contains("高評価よろしくお願い")
        || compact.contains("字幕作成")
    {
        return true;
    }

    const EN_EXACT_HALLUCINATIONS: &[&str] = &[
        "thank you for watching",
        "thanks for watching",
        "please subscribe",
        "subtitles by amara.org",
        "amara.org",
        "mbc news",
    ];

    EN_EXACT_HALLUCINATIONS
        .iter()
        .any(|phrase| lower == *phrase || lower.contains("amara.org"))
}

fn split_sentences_preserving_terminators(text: &str) -> Vec<String> {
    let mut sentences = Vec::new();
    let mut current = String::new();
    for ch in text.chars() {
        current.push(ch);
        if matches!(ch, '。' | '！' | '？' | '!' | '?') {
            let trimmed = current.trim().to_string();
            if !trimmed.is_empty() {
                sentences.push(trimmed);
            }
            current.clear();
        }
    }
    let tail = current.trim().to_string();
    if !tail.is_empty() {
        sentences.push(tail);
    }
    sentences
}

fn collapse_repeated_clauses(sentence: &str) -> String {
    // Handle space-separated exact repeated phrases (e.g. "ありがとうございます ありがとうございます")
    let parts: Vec<&str> = sentence.split_whitespace().collect();
    if parts.len() >= 2 {
        let mut deduped: Vec<&str> = Vec::with_capacity(parts.len());
        let mut repeat_run = 1usize;
        for part in parts {
            if let Some(&prev) = deduped.last() {
                let prev_norm = strip_edge_punctuation(prev);
                let cur_norm = strip_edge_punctuation(part);
                if !cur_norm.is_empty() && prev_norm == cur_norm {
                    repeat_run += 1;
                    // Collapse immediately for clauses >= 4 chars, or 3+ repeats for short tokens.
                    if cur_norm.chars().count() >= 4 || repeat_run >= 3 {
                        continue;
                    }
                } else {
                    repeat_run = 1;
                }
            }
            deduped.push(part);
        }
        return deduped.join(" ");
    }
    sentence.to_string()
}

/// Filter common Whisper Japanese hallucinations and collapse consecutive exact
/// duplicate sentences (e.g. "よろしくお願いします。よろしくお願いします。").
pub fn filter_whisper_hallucination(raw: &str) -> String {
    let cleaned = strip_bracketed_non_speech(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || strip_edge_punctuation(trimmed).is_empty() {
        return String::new();
    }

    if is_known_hallucination_phrase(trimmed) {
        return String::new();
    }

    let sentences = split_sentences_preserving_terminators(trimmed);
    let mut kept: Vec<String> = Vec::with_capacity(sentences.len());
    let mut last_norm: Option<String> = None;

    for sentence in sentences {
        if is_known_hallucination_phrase(&sentence) {
            continue;
        }
        let collapsed = collapse_repeated_clauses(&sentence);
        let norm: String = strip_edge_punctuation(&collapsed)
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        if norm.is_empty() {
            continue;
        }
        if last_norm.as_deref() == Some(norm.as_str()) {
            continue;
        }
        last_norm = Some(norm);
        kept.push(collapsed);
    }

    let joined = kept.join("");
    if strip_edge_punctuation(&joined).is_empty() {
        String::new()
    } else {
        joined
    }
}

/// Transcribe 16 kHz mono f32 PCM audio directly in Rust using the pre-loaded
/// reusable `WhisperState`, avoiding Base64 encoding/decoding round-trips.
pub async fn transcribe_pcm(
    state: &WhisperModelState,
    audio_data: Vec<f32>,
    language: Option<String>,
    initial_prompt: Option<String>,
) -> Result<String, String> {
    if audio_data.is_empty() {
        return Err("No audio data provided".to_string());
    }

    if !state.is_loaded() {
        return Err("Whisper model not loaded. Call load_whisper_model first.".to_string());
    }

    let lang = language.unwrap_or_else(|| "ja".to_string());
    let prompt = normalize_initial_prompt(initial_prompt.as_deref());
    let logical_processors = logical_processor_count();
    let thread_count = adaptive_thread_count_for(logical_processors);
    let audio_duration_ms = (audio_data.len() as u64 * 1000) / 16000;
    log::info!(
        "Transcribing {} samples ({:.1}s) with language={}, prompt_chars={} using {}/{} threads",
        audio_data.len(),
        audio_data.len() as f64 / 16000.0,
        lang,
        prompt.as_ref().map(|p| p.chars().count()).unwrap_or(0),
        thread_count,
        logical_processors
    );

    let diagnostic_language = lang.clone();
    let engine_arc = state.engine.clone();
    let started_at = Instant::now();

    // Acquire the reusable WhisperState asynchronously so queued segments wait
    // without consuming blocking worker threads.
    let mut engine_guard = engine_arc.lock_owned().await;
    if engine_guard.is_none() {
        return Err("Whisper model not loaded. Call load_whisper_model first.".to_string());
    }

    let (transcription_result, backend_used) = match tokio::task::spawn_blocking(move || {
        let Some(loaded) = engine_guard.as_mut() else {
            return (
                Err("Whisper model not loaded. Call load_whisper_model first.".to_string()),
                default_backend_label().to_string(),
            );
        };

        let backend_label = loaded.backend.clone();
        let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
        params.set_language(Some(&lang));
        params.set_n_threads(thread_count);
        params.set_print_progress(false);
        params.set_print_realtime(false);
        params.set_print_timestamps(false);
        params.set_no_timestamps(true);
        params.set_suppress_blank(true);
        params.set_suppress_nst(true);
        params.set_temperature(0.0);
        params.set_single_segment(false);
        if let Some(ref p) = prompt {
            params.set_initial_prompt(p);
        }

        if let Err(e) = loaded.state.full(params, &audio_data) {
            return (Err(format!("Transcription failed: {e}")), backend_label);
        }

        let mut text = String::new();
        for segment in loaded.state.as_iter() {
            text.push_str(&segment.to_string());
        }

        let raw = text.trim();
        let filtered = filter_whisper_hallucination(raw);
        log::info!(
            "Whisper transcription completed: model={}, backend={}, raw_chars={}, filtered_chars={}",
            loaded.model_id,
            backend_label,
            raw.chars().count(),
            filtered.chars().count()
        );
        (Ok(filtered), backend_label)
    })
    .await
    {
        Ok(res) => res,
        Err(error) => (
            Err(format!("Task join error: {error}")),
            default_backend_label().to_string(),
        ),
    };

    let processing_duration_ms = started_at.elapsed().as_millis() as u64;
    state.record_diagnostic(WhisperDiagnosticEntry {
        timestamp_ms: current_timestamp_ms(),
        audio_duration_ms,
        processing_duration_ms,
        thread_count,
        logical_processor_count: logical_processors,
        backend: backend_used,
        language: diagnostic_language,
        status: if transcription_result.is_ok() {
            "success".to_string()
        } else {
            "error".to_string()
        },
        error: transcription_result.as_ref().err().cloned(),
    });

    transcription_result
}

#[tauri::command]
pub async fn transcribe_audio(
    audio_base64: String,
    language: Option<String>,
    initial_prompt: Option<String>,
    state: State<'_, WhisperModelState>,
) -> Result<String, String> {
    use base64::Engine;

    let raw_bytes = base64::engine::general_purpose::STANDARD
        .decode(&audio_base64)
        .map_err(|e| format!("Failed to decode audio base64: {e}"))?;

    if raw_bytes.len() < 4 {
        return Err("No audio data provided".to_string());
    }

    let audio_data: Vec<f32> = raw_bytes
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();

    transcribe_pcm(&state, audio_data, language, initial_prompt).await
}

#[tauri::command]
pub fn get_whisper_diagnostics(
    state: State<'_, WhisperModelState>,
) -> Result<Vec<WhisperDiagnosticEntry>, String> {
    let diagnostics = state.diagnostics.lock().map_err(|e| e.to_string())?;
    Ok(diagnostics.iter().cloned().collect())
}

#[tauri::command]
pub fn clear_whisper_diagnostics(state: State<'_, WhisperModelState>) -> Result<(), String> {
    state.diagnostics.lock().map_err(|e| e.to_string())?.clear();
    Ok(())
}

#[tauri::command]
pub async fn delete_whisper_model(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
    model_id: Option<String>,
) -> Result<(), String> {
    let spec = resolve_target_spec(&app, model_id)?;

    let should_unload = state
        .loaded_meta()
        .as_ref()
        .map(|m| m.model_id == spec.id)
        .unwrap_or(false);

    if should_unload {
        state.set_loaded_meta(None);
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = None;
    }

    let path = model_path_for(&app, spec)?;
    if path.exists() {
        tokio::fs::remove_file(&path)
            .await
            .map_err(|e| format!("Failed to delete model: {e}"))?;
        log::info!("Whisper model '{}' deleted", spec.id);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn diagnostic(timestamp_ms: u64) -> WhisperDiagnosticEntry {
        WhisperDiagnosticEntry {
            timestamp_ms,
            audio_duration_ms: 1000,
            processing_duration_ms: 500,
            thread_count: 4,
            logical_processor_count: 4,
            backend: "CPU".to_string(),
            language: "ja".to_string(),
            status: "success".to_string(),
            error: None,
        }
    }

    #[test]
    fn adaptive_threads_use_three_quarters_with_a_twelve_thread_cap() {
        assert_eq!(adaptive_thread_count_for(1), 1);
        assert_eq!(adaptive_thread_count_for(2), 2);
        assert_eq!(adaptive_thread_count_for(4), 4);
        assert_eq!(adaptive_thread_count_for(8), 6);
        assert_eq!(adaptive_thread_count_for(16), 12);
        assert_eq!(adaptive_thread_count_for(32), 12);
    }

    #[test]
    fn diagnostics_are_newest_first_and_bounded() {
        let state = WhisperModelState::new();
        for timestamp in 0..(MAX_DIAGNOSTIC_ENTRIES as u64 + 3) {
            state.record_diagnostic(diagnostic(timestamp));
        }

        let diagnostics = state.diagnostics.lock().unwrap();
        assert_eq!(diagnostics.len(), MAX_DIAGNOSTIC_ENTRIES);
        assert_eq!(diagnostics.front().unwrap().timestamp_ms, 27);
        assert_eq!(diagnostics.back().unwrap().timestamp_ms, 3);
    }

    #[test]
    fn model_catalog_contains_expected_ids_and_default() {
        assert!(find_model_spec("base").is_some());
        assert!(find_model_spec("small-q5_1").is_some());
        assert!(find_model_spec("small").is_some());
        assert!(find_model_spec("large-v3-turbo-q5_0").is_some());
        assert!(find_model_spec("nonexistent").is_none());
        assert_eq!(default_model_spec().id, "small");
    }

    #[test]
    fn hallucination_filter_removes_broadcast_boilerplate_and_non_speech_tags() {
        assert_eq!(filter_whisper_hallucination("ご視聴ありがとうございました。"), "");
        assert_eq!(
            filter_whisper_hallucination("チャンネル登録よろしくお願いします！"),
            ""
        );
        assert_eq!(filter_whisper_hallucination("  [音楽] ♪ "), "");
        assert_eq!(filter_whisper_hallucination("[BLANK_AUDIO]"), "");
        assert_eq!(filter_whisper_hallucination("Thank you for watching."), "");
        assert_eq!(filter_whisper_hallucination("。。。"), "");
        assert_eq!(
            filter_whisper_hallucination("（拍手）こんにちは！"),
            "こんにちは！"
        );
    }

    #[test]
    fn hallucination_filter_collapses_duplicate_sentences_and_preserves_real_japanese() {
        assert_eq!(
            filter_whisper_hallucination("よろしくお願いします。よろしくお願いします。"),
            "よろしくお願いします。"
        );
        assert_eq!(
            filter_whisper_hallucination("はい。はい。はい。"),
            "はい。"
        );
        assert_eq!(
            filter_whisper_hallucination("ありがとうございます ありがとうございます"),
            "ありがとうございます"
        );
        // Legitimate conversational Japanese must stay untouched.
        assert_eq!(
            filter_whisper_hallucination("いいえ、日本にいません。今ベトナムにいます。"),
            "いいえ、日本にいません。今ベトナムにいます。"
        );
        assert_eq!(
            filter_whisper_hallucination("ありがとうございました。"),
            "ありがとうございました。"
        );
        assert_eq!(
            filter_whisper_hallucination("お疲れ様でした。"),
            "お疲れ様でした。"
        );
        assert_eq!(
            filter_whisper_hallucination("いろいろあります。"),
            "いろいろあります。"
        );
    }

    #[test]
    fn normalize_initial_prompt_trims_and_bounds_length() {
        assert_eq!(normalize_initial_prompt(None), None);
        assert_eq!(normalize_initial_prompt(Some("   \n\t ")), None);
        assert_eq!(
            normalize_initial_prompt(Some("  カフェ  注文   アイスコーヒー  ")),
            Some("カフェ 注文 アイスコーヒー".to_string())
        );
        let long_prompt = "あ".repeat(MAX_INITIAL_PROMPT_CHARS + 40);
        assert_eq!(
            normalize_initial_prompt(Some(&long_prompt))
                .unwrap()
                .chars()
                .count(),
            MAX_INITIAL_PROMPT_CHARS
        );
    }
}
