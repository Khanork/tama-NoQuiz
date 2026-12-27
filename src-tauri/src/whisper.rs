use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
};

pub const DEFAULT_MODEL_ID: &str = "small";
const SELECTED_MODEL_FILE: &str = "selected_model.txt";
const WHISPER_CPU_THREADS_FILE: &str = "cpu_num_threads.txt";
const MAX_DIAGNOSTIC_ENTRIES: usize = 25;
const MAX_INITIAL_PROMPT_CHARS: usize = 240;
/// Minimum active-frame RMS energy for 16 kHz mono f32 PCM to be treated as non-silent speech.
pub const MIN_SPEECH_RMS: f32 = 0.002;
/// Frame size (32 ms at 16 kHz, matching Silero VAD) for active-speech RMS gating.
const ACTIVE_RMS_FRAME_SAMPLES: usize = 512;
/// Minimum number of active frames required to pass the RMS gate (3 × 32 ms = 96 ms),
/// matching VAD `ONSET_FRAMES` so single-frame clicks cannot pass while silence padding
/// does not dilute quiet utterances.
const ACTIVE_RMS_MIN_FRAMES: usize = 3;
/// Skip Whisper segments whose `no_speech_probability` meets or exceeds this threshold.
pub const MAX_SEGMENT_NO_SPEECH_PROB: f32 = 0.70;

/// Average grouped-span log-probability below which ASR output is flagged as low confidence.
pub const ASR_LOW_CONFIDENCE_AVG_LOGPROB: f32 = -0.65;
/// Minimum grouped-span probability below which ASR output is flagged as low confidence.
pub const ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB: f32 = 0.35;
/// Grouped-span probability threshold below which a span is included in `low_confidence_spans`.
pub const ASR_LOW_CONFIDENCE_SPAN_PROB: f32 = 0.45;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrTokenSpan {
    pub text: String,
    pub prob: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrConfidence {
    pub avg_logprob: f32,
    pub min_token_prob: f32,
    pub no_speech_prob: f32,
    pub low_confidence: bool,
    pub low_confidence_spans: Vec<AsrTokenSpan>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TranscriptionResult {
    pub text: String,
    pub confidence: Option<AsrConfidence>,
}

#[derive(Clone, Debug)]
pub struct RawTokenPiece {
    pub token_id: i32,
    pub bytes: Vec<u8>,
    pub prob: f32,
}

pub fn pcm_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum_sq: f64 = samples
        .iter()
        .map(|&s| {
            let v = s as f64;
            v * v
        })
        .sum();
    (sum_sq / samples.len() as f64).sqrt() as f32
}

/// Compute active-speech RMS across 32 ms frames so 384 ms pre-roll and 800-2000 ms
/// trailing silence do not dilute short or quiet utterances. Uses the 3rd-loudest
/// 32 ms frame (96 ms sustained energy) to reject single-frame clicks while preserving
/// genuine quiet speech.
pub fn pcm_active_rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    if samples.len() < ACTIVE_RMS_FRAME_SAMPLES * ACTIVE_RMS_MIN_FRAMES {
        return pcm_rms(samples);
    }

    let mut frame_rms: Vec<f32> = samples
        .chunks_exact(ACTIVE_RMS_FRAME_SAMPLES)
        .map(pcm_rms)
        .collect();

    if frame_rms.len() < ACTIVE_RMS_MIN_FRAMES {
        return pcm_rms(samples);
    }

    frame_rms.sort_by(|a, b| b.total_cmp(a));
    frame_rms[ACTIVE_RMS_MIN_FRAMES - 1]
}

/// Compute `AsrConfidence` from raw Whisper token pieces, skipping special tokens
/// (`token_id >= token_eot`) and grouping incomplete UTF-8 multi-byte sequences into
/// complete UTF-8 spans using conservative `min` probability so trailing UTF-8
/// continuation bytes (`p ≈ 0.99`) never inflate confidence.
pub fn compute_asr_confidence(
    tokens: &[RawTokenPiece],
    token_eot: i32,
    no_speech_prob: f32,
) -> Option<AsrConfidence> {
    let mut spans: Vec<AsrTokenSpan> = Vec::new();
    let mut pending_bytes: Vec<u8> = Vec::new();
    let mut pending_probs: Vec<f32> = Vec::new();

    let flush_span = |bytes: &mut Vec<u8>, probs: &mut Vec<f32>, out: &mut Vec<AsrTokenSpan>| {
        if bytes.is_empty() || probs.is_empty() {
            bytes.clear();
            probs.clear();
            return;
        }
        let text = String::from_utf8_lossy(bytes).into_owned();
        let span_prob = probs
            .iter()
            .copied()
            .fold(1.0_f32, f32::min)
            .clamp(1e-6, 1.0);
        if !text.is_empty() {
            out.push(AsrTokenSpan {
                text,
                prob: span_prob,
            });
        }
        bytes.clear();
        probs.clear();
    };

    for piece in tokens {
        if piece.token_id >= token_eot || piece.bytes.is_empty() {
            continue;
        }
        let clamped_prob = if piece.prob.is_finite() {
            piece.prob.clamp(1e-6, 1.0)
        } else {
            1e-6
        };
        pending_bytes.extend_from_slice(&piece.bytes);
        pending_probs.push(clamped_prob);

        match std::str::from_utf8(&pending_bytes) {
            Ok(_) => flush_span(&mut pending_bytes, &mut pending_probs, &mut spans),
            Err(err) => {
                if err.error_len().is_some() {
                    // Truly invalid UTF-8 byte sequence (not just incomplete tail): flush lossily.
                    flush_span(&mut pending_bytes, &mut pending_probs, &mut spans);
                }
            }
        }
    }
    flush_span(&mut pending_bytes, &mut pending_probs, &mut spans);

    // Filter out pure-whitespace spans when computing confidence metrics.
    let scored_spans: Vec<&AsrTokenSpan> = spans
        .iter()
        .filter(|span| !span.text.trim().is_empty())
        .collect();

    if scored_spans.is_empty() {
        return None;
    }

    let mut sum_logprob = 0.0_f64;
    let mut min_token_prob = 1.0_f32;
    let mut low_confidence_spans: Vec<AsrTokenSpan> = Vec::new();

    for span in &scored_spans {
        let p = span.prob.clamp(1e-6, 1.0);
        sum_logprob += (p as f64).ln();
        if p < min_token_prob {
            min_token_prob = p;
        }
        if p < ASR_LOW_CONFIDENCE_SPAN_PROB {
            low_confidence_spans.push(AsrTokenSpan {
                text: span.text.trim().to_string(),
                prob: p,
            });
        }
    }

    let avg_logprob = (sum_logprob / scored_spans.len() as f64) as f32;
    let low_confidence = avg_logprob < ASR_LOW_CONFIDENCE_AVG_LOGPROB
        || min_token_prob < ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB;

    Some(AsrConfidence {
        avg_logprob,
        min_token_prob,
        no_speech_prob: if no_speech_prob.is_finite() {
            no_speech_prob.clamp(0.0, 1.0)
        } else {
            0.0
        },
        low_confidence,
        low_confidence_spans,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SttEngineKind {
    Whisper,
    ReazonSpeech,
}

#[derive(Clone, Copy, Debug)]
pub struct ModelArtifactFile {
    pub filename: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub approx_bytes: u64,
}

#[derive(Clone, Copy, Debug)]
pub struct WhisperModelSpec {
    pub id: &'static str,
    pub engine: SttEngineKind,
    pub label: &'static str,
    /// File name for single-file Whisper models, or subdirectory name for multi-file models.
    pub filename: &'static str,
    pub url: &'static str,
    /// Primary SHA-256 digest (for single-file Whisper models, matches `files[0].sha256`).
    pub sha256: &'static str,
    pub approx_size_mb: u32,
    pub files: &'static [ModelArtifactFile],
}

const REAZON_K2_V2_HYBRID_FILES: &[ModelArtifactFile] = &[
    ModelArtifactFile {
        filename: "encoder-epoch-99-avg-1.int8.onnx",
        url: "https://huggingface.co/reazon-research/reazonspeech-k2-v2/resolve/main/encoder-epoch-99-avg-1.int8.onnx",
        sha256: "2c7bd08a8a99f9ddd0d9e458456577b1f6279214e51426f114f9eced44c54e1d",
        approx_bytes: 154_670_139,
    },
    ModelArtifactFile {
        filename: "decoder-epoch-99-avg-1.onnx",
        url: "https://huggingface.co/reazon-research/reazonspeech-k2-v2/resolve/main/decoder-epoch-99-avg-1.onnx",
        sha256: "58b18211ae06265466bfa17172dab574df94f76c8bcb61a3640c28ba860e4124",
        approx_bytes: 11_767_836,
    },
    ModelArtifactFile {
        filename: "joiner-epoch-99-avg-1.onnx",
        url: "https://huggingface.co/reazon-research/reazonspeech-k2-v2/resolve/main/joiner-epoch-99-avg-1.onnx",
        sha256: "d38a81d1191c9ed6de6a1719503692e07e3e973e2364adde0abae5eaaded1174",
        approx_bytes: 10_720_115,
    },
    ModelArtifactFile {
        filename: "tokens.txt",
        url: "https://huggingface.co/reazon-research/reazonspeech-k2-v2/resolve/main/tokens.txt",
        sha256: "2c3ac659818a48a0c04010e0593bbc4d7c8a24a054340b01131499c05fd52def",
        approx_bytes: 45_754,
    },
];

const WHISPER_BASE_FILES: &[ModelArtifactFile] = &[ModelArtifactFile {
    filename: "ggml-base.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
    sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
    approx_bytes: 147_964_211,
}];

const WHISPER_SMALL_Q5_FILES: &[ModelArtifactFile] = &[ModelArtifactFile {
    filename: "ggml-small-q5_1.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
    sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
    approx_bytes: 190_085_487,
}];

const WHISPER_SMALL_FILES: &[ModelArtifactFile] = &[ModelArtifactFile {
    filename: "ggml-small.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
    sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
    approx_bytes: 487_601_967,
}];

const WHISPER_TURBO_Q5_FILES: &[ModelArtifactFile] = &[ModelArtifactFile {
    filename: "ggml-large-v3-turbo-q5_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
    sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    approx_bytes: 574_041_195,
}];

pub const WHISPER_MODEL_CATALOG: &[WhisperModelSpec] = &[
    WhisperModelSpec {
        id: "reazonspeech-k2-v2",
        engine: SttEngineKind::ReazonSpeech,
        label: "ReazonSpeech v2 (Japanese, ~177 MB — Recommended)",
        filename: "reazonspeech-k2-v2",
        url: "https://huggingface.co/reazon-research/reazonspeech-k2-v2/resolve/main/encoder-epoch-99-avg-1.int8.onnx",
        sha256: "2c7bd08a8a99f9ddd0d9e458456577b1f6279214e51426f114f9eced44c54e1d",
        approx_size_mb: 177,
        files: REAZON_K2_V2_HYBRID_FILES,
    },
    WhisperModelSpec {
        id: "base",
        engine: SttEngineKind::Whisper,
        label: "Base (~142 MB)",
        filename: "ggml-base.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        approx_size_mb: 142,
        files: WHISPER_BASE_FILES,
    },
    WhisperModelSpec {
        id: "small-q5_1",
        engine: SttEngineKind::Whisper,
        label: "Small Q5_1 (~182 MB)",
        filename: "ggml-small-q5_1.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
        sha256: "ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb",
        approx_size_mb: 182,
        files: WHISPER_SMALL_Q5_FILES,
    },
    WhisperModelSpec {
        id: "small",
        engine: SttEngineKind::Whisper,
        label: "Small (~466 MB)",
        filename: "ggml-small.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        approx_size_mb: 466,
        files: WHISPER_SMALL_FILES,
    },
    WhisperModelSpec {
        id: "large-v3-turbo-q5_0",
        engine: SttEngineKind::Whisper,
        label: "Large v3 Turbo Q5_0 (~547 MB)",
        filename: "ggml-large-v3-turbo-q5_0.bin",
        url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin",
        sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        approx_size_mb: 547,
        files: WHISPER_TURBO_Q5_FILES,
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

enum LoadedSttEngine {
    Whisper {
        model_id: String,
        backend: String,
        context: WhisperContext,
        state: WhisperState,
    },
    ReazonSpeech {
        model_id: String,
        backend: String,
        recognizer: crate::reazon::ReazonRecognizer,
    },
}

impl LoadedSttEngine {
    fn model_id(&self) -> &str {
        match self {
            LoadedSttEngine::Whisper { model_id, .. }
            | LoadedSttEngine::ReazonSpeech { model_id, .. } => model_id,
        }
    }

    fn backend(&self) -> &str {
        match self {
            LoadedSttEngine::Whisper { backend, .. }
            | LoadedSttEngine::ReazonSpeech { backend, .. } => backend,
        }
    }
}

pub struct WhisperModelState {
    engine: Arc<tokio::sync::Mutex<Option<LoadedSttEngine>>>,
    loaded_meta: Mutex<Option<LoadedModelMeta>>,
    configured_cpu_threads: Mutex<Option<u32>>,
    pub is_downloading: AtomicBool,
    download_cancelled: AtomicBool,
    diagnostics: Mutex<VecDeque<WhisperDiagnosticEntry>>,
}

impl WhisperModelState {
    pub fn new() -> Self {
        Self {
            engine: Arc::new(tokio::sync::Mutex::new(None)),
            loaded_meta: Mutex::new(None),
            configured_cpu_threads: Mutex::new(None),
            is_downloading: AtomicBool::new(false),
            download_cancelled: AtomicBool::new(false),
            diagnostics: Mutex::new(VecDeque::new()),
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.loaded_meta
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub fn loaded_model_id(&self) -> Option<String> {
        self.loaded_meta
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|m| m.model_id.clone())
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

    fn configured_cpu_threads(&self) -> Option<u32> {
        *self
            .configured_cpu_threads
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn set_configured_cpu_threads(&self, threads: Option<u32>) {
        let mut guard = self
            .configured_cpu_threads
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = threads;
    }

    fn effective_cpu_threads(&self) -> u32 {
        let logical = crate::tts_manager::logical_cpu_cores();
        let physical = crate::tts_manager::detect_physical_cpu_cores();
        resolve_whisper_cpu_threads(self.configured_cpu_threads(), physical, logical)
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
    pub configured_cpu_threads: Option<u32>,
    pub effective_cpu_threads: u32,
    pub default_cpu_threads: u32,
    pub physical_cpu_cores: u32,
    pub logical_cpu_cores: u32,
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

/// Default Whisper CPU thread budget designed to coexist with VOICEVOX
/// (which defaults to `physical_cores` threads) while leaving at least 1
/// logical thread for the OS, audio, and UI so barge-in does not spin-lock.
///
/// Formula: `(logical - physical - 1).clamp(min(2, physical), physical)`.
/// Examples: 4C/8T -> 3, 6C/12T -> 5, 8C/16T -> 7, 4C/4T -> 2, 1C/1T -> 1.
fn default_whisper_cpu_threads_for(physical_cores: u32, logical_cores: u32) -> u32 {
    let logical = logical_cores.max(1);
    let max_default = physical_cores.clamp(1, logical);
    let min_default = 2u32.min(max_default);
    logical
        .saturating_sub(physical_cores)
        .saturating_sub(1)
        .clamp(min_default, max_default)
}

fn resolve_whisper_cpu_threads(
    configured: Option<u32>,
    physical_cores: u32,
    logical_cores: u32,
) -> u32 {
    let max_threads = logical_cores.max(1);
    match configured {
        Some(n) if n > 0 => n.clamp(1, max_threads),
        _ => default_whisper_cpu_threads_for(physical_cores, max_threads),
    }
}

fn whisper_cpu_threads_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(models_dir(app)?.join(WHISPER_CPU_THREADS_FILE))
}

fn sync_cpu_threads_from_disk(app: &AppHandle, state: &WhisperModelState) -> Option<u32> {
    let logical = crate::tts_manager::logical_cpu_cores();
    let configured = whisper_cpu_threads_file(app)
        .ok()
        .and_then(|path| crate::tts_manager::read_cpu_threads_from_file(&path))
        .map(|n| n.clamp(1, logical));
    state.set_configured_cpu_threads(configured);
    configured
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

fn artifact_dest_path(root: &Path, spec: &WhisperModelSpec, file: &ModelArtifactFile) -> PathBuf {
    match spec.engine {
        SttEngineKind::Whisper => root.join(file.filename),
        SttEngineKind::ReazonSpeech => root.join(spec.filename).join(file.filename),
    }
}

fn model_exists_in_dir(root: &Path, spec: &WhisperModelSpec) -> bool {
    !spec.files.is_empty()
        && spec
            .files
            .iter()
            .all(|f| artifact_dest_path(root, spec, f).is_file())
}

fn model_size_in_dir(root: &Path, spec: &WhisperModelSpec) -> u64 {
    spec.files
        .iter()
        .filter_map(|f| std::fs::metadata(artifact_dest_path(root, spec, f)).ok())
        .map(|m| m.len())
        .sum()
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

/// Create a `LoadedSttEngine` for either a Whisper `.bin` model or a multi-file
/// ONNX ReazonSpeech model directory.
fn load_stt_bundle(
    root_dir: &Path,
    spec: &'static WhisperModelSpec,
    cpu_threads: usize,
) -> Result<LoadedSttEngine, String> {
    match spec.engine {
        SttEngineKind::ReazonSpeech => {
            let model_dir = root_dir.join(spec.filename);
            let enc = model_dir.join(spec.files[0].filename);
            let dec = model_dir.join(spec.files[1].filename);
            let joiner = model_dir.join(spec.files[2].filename);
            let tokens = model_dir.join(spec.files[3].filename);
            let recognizer =
                crate::reazon::ReazonRecognizer::load(&enc, &dec, &joiner, &tokens, cpu_threads)?;
            Ok(LoadedSttEngine::ReazonSpeech {
                model_id: spec.id.to_string(),
                backend: "ONNX CPU".to_string(),
                recognizer,
            })
        }
        SttEngineKind::Whisper => {
            let path = root_dir.join(spec.filename);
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

            Ok(LoadedSttEngine::Whisper {
                model_id: spec.id.to_string(),
                backend,
                context,
                state,
            })
        }
    }
}

/// Automatically load the selected STT model at startup if it's already downloaded.
pub async fn auto_load_if_downloaded(app: &AppHandle, state: &WhisperModelState) {
    let _ = sync_cpu_threads_from_disk(app, state);
    if state.is_loaded() {
        return;
    }

    let spec = read_selected_model_spec(app);
    let root_dir = match models_dir(app) {
        Ok(d) => d,
        Err(_) => return,
    };

    if !model_exists_in_dir(&root_dir, spec) {
        log::info!(
            "STT model '{}' not downloaded yet, skipping auto-load",
            spec.id
        );
        return;
    }

    let cpu_threads = state.effective_cpu_threads() as usize;
    log::info!(
        "Auto-loading STT model '{}' from {}",
        spec.id,
        root_dir.join(spec.filename).display()
    );

    let root_clone = root_dir.clone();
    let bundle = match tokio::task::spawn_blocking(move || {
        load_stt_bundle(&root_clone, spec, cpu_threads)
    })
    .await
    {
        Ok(Ok(bundle)) => bundle,
        Ok(Err(e)) => {
            log::warn!("Failed to auto-load STT model: {e}");
            return;
        }
        Err(e) => {
            log::warn!("STT auto-load task failed: {e}");
            return;
        }
    };

    let meta = LoadedModelMeta {
        model_id: bundle.model_id().to_string(),
        backend: bundle.backend().to_string(),
    };
    {
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = Some(bundle);
    }
    state.set_loaded_meta(Some(meta.clone()));
    log::info!(
        "STT model '{}' auto-loaded successfully (backend={})",
        meta.model_id,
        meta.backend
    );
}

fn build_model_status(app: &AppHandle, state: &WhisperModelState) -> Result<ModelStatus, String> {
    let configured_cpu_threads = sync_cpu_threads_from_disk(app, state);
    let logical_cpu_cores = crate::tts_manager::logical_cpu_cores();
    let physical_cpu_cores = crate::tts_manager::detect_physical_cpu_cores();
    let default_cpu_threads =
        default_whisper_cpu_threads_for(physical_cpu_cores, logical_cpu_cores);
    let effective_cpu_threads = resolve_whisper_cpu_threads(
        configured_cpu_threads,
        physical_cpu_cores,
        logical_cpu_cores,
    );

    let spec = read_selected_model_spec(app);
    let root_dir = models_dir(app)?;
    let path = root_dir.join(spec.filename);
    let exists = model_exists_in_dir(&root_dir, spec);
    let size = if exists {
        model_size_in_dir(&root_dir, spec)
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
        configured_cpu_threads,
        effective_cpu_threads,
        default_cpu_threads,
        physical_cpu_cores,
        logical_cpu_cores,
    })
}

#[tauri::command]
pub async fn set_whisper_cpu_threads(
    app: AppHandle,
    state: State<'_, WhisperModelState>,
    threads: Option<u32>,
) -> Result<ModelStatus, String> {
    let logical = crate::tts_manager::logical_cpu_cores();
    let normalized = threads.filter(|&n| n > 0).map(|n| n.clamp(1, logical));
    let config_path = whisper_cpu_threads_file(&app)?;
    crate::tts_manager::write_cpu_threads_to_file(&config_path, normalized)?;
    state.set_configured_cpu_threads(normalized);

    // ONNX sessions fix intra_threads at creation time; reload ReazonSpeech if active.
    if let Some(meta) = state.loaded_meta() {
        if let Some(spec) = find_model_spec(&meta.model_id) {
            if spec.engine == SttEngineKind::ReazonSpeech {
                let target_threads = state.effective_cpu_threads() as usize;
                let root_dir = models_dir(&app)?;
                if model_exists_in_dir(&root_dir, spec) {
                    let bundle = tokio::task::spawn_blocking(move || {
                        load_stt_bundle(&root_dir, spec, target_threads)
                    })
                    .await
                    .map_err(|e| format!("Task join error: {e}"))??;
                    let mut engine_guard = state.engine.lock().await;
                    *engine_guard = Some(bundle);
                }
            }
        }
    }

    build_model_status(&app, &state)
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
            let exists = model_exists_in_dir(&dir, spec);
            let size_bytes = if exists {
                model_size_in_dir(&dir, spec)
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

    let root_dir = models_dir(&app)?;
    let currently_loaded = state.loaded_meta();

    // Never unload an active model when switching to a model that has not been downloaded yet.
    if !model_exists_in_dir(&root_dir, spec) {
        if currently_loaded.is_none() {
            write_selected_model_id(&app, spec.id)?;
        }
        return build_model_status(&app, &state);
    }

    write_selected_model_id(&app, spec.id)?;

    let needs_unload = currently_loaded
        .as_ref()
        .map(|m| m.model_id != spec.id)
        .unwrap_or(false);

    if needs_unload {
        state.set_loaded_meta(None);
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = None;
        log::info!("Unloaded previous STT model before switching to '{}'", spec.id);
    }

    if auto_load.unwrap_or(true)
        && state
            .loaded_meta()
            .as_ref()
            .map(|m| m.model_id.as_str())
            != Some(spec.id)
    {
        let root_clone = root_dir.clone();
        let cpu_threads = state.effective_cpu_threads() as usize;
        let bundle = tokio::task::spawn_blocking(move || {
            load_stt_bundle(&root_clone, spec, cpu_threads)
        })
        .await
        .map_err(|e| format!("Task join error: {e}"))??;

        let meta = LoadedModelMeta {
            model_id: bundle.model_id().to_string(),
            backend: bundle.backend().to_string(),
        };
        {
            let mut engine_guard = state.engine.lock().await;
            *engine_guard = Some(bundle);
        }
        state.set_loaded_meta(Some(meta));
        log::info!("Loaded switched STT model '{}'", spec.id);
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

    if let Some(meta) = state.loaded_meta() {
        if meta.model_id == spec.id {
            if read_selected_model_spec(&app).id != spec.id {
                write_selected_model_id(&app, spec.id)?;
            }
            log::info!("STT model '{}' already loaded", spec.id);
            return Ok(());
        }
    }

    let root_dir = models_dir(&app)?;

    if !model_exists_in_dir(&root_dir, spec) {
        download_model(&app, &state, spec).await?;
    }

    let root_clone = root_dir.clone();
    let cpu_threads = state.effective_cpu_threads() as usize;
    let bundle = tokio::task::spawn_blocking(move || {
        log::info!(
            "Loading STT model '{}' from {}",
            spec.id,
            root_clone.join(spec.filename).display()
        );
        load_stt_bundle(&root_clone, spec, cpu_threads)
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))??;

    let meta = LoadedModelMeta {
        model_id: bundle.model_id().to_string(),
        backend: bundle.backend().to_string(),
    };
    {
        let mut engine_guard = state.engine.lock().await;
        *engine_guard = Some(bundle);
    }
    state.set_loaded_meta(Some(meta.clone()));
    if read_selected_model_spec(&app).id != spec.id {
        write_selected_model_id(&app, spec.id)?;
    }
    log::info!(
        "STT model '{}' loaded successfully (backend={})",
        meta.model_id,
        meta.backend
    );

    Ok(())
}

#[tauri::command]
pub fn cancel_whisper_download(state: State<'_, WhisperModelState>) -> Result<(), String> {
    if state.is_downloading.load(Ordering::Relaxed) {
        state.download_cancelled.store(true, Ordering::SeqCst);
        log::info!("Requested cancellation of STT model download");
    }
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

    state.download_cancelled.store(false, Ordering::SeqCst);
    let result = download_model_inner(app, state, spec).await;
    state.is_downloading.store(false, Ordering::Relaxed);
    state.download_cancelled.store(false, Ordering::SeqCst);
    result
}

async fn download_model_inner(
    app: &AppHandle,
    state: &WhisperModelState,
    spec: &WhisperModelSpec,
) -> Result<(), String> {
    let dir = models_dir(app)?;
    let model_id = spec.id.to_string();
    let total_expected: u64 = spec.files.iter().map(|f| f.approx_bytes).sum();
    let mut completed_bytes: u64 = 0;

    for file in spec.files {
        let dest = artifact_dest_path(&dir, spec, file);

        // Skip files already present with a valid SHA-256 (e.g. resuming a multi-file download).
        if dest.is_file() {
            let dest_check = dest.clone();
            let sha_owned = file.sha256.to_string();
            let valid = tokio::task::spawn_blocking(move || {
                crate::downloads::verify_file_sha256(&dest_check, &sha_owned).is_ok()
            })
            .await
            .unwrap_or(false);
            if valid {
                let len = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(file.approx_bytes);
                completed_bytes = completed_bytes.saturating_add(len);
                let percent = if total_expected > 0 {
                    ((completed_bytes as f64 / total_expected as f64) * 100.0).min(100.0) as u32
                } else {
                    100
                };
                let _ = app.emit(
                    "whisper-download-progress",
                    DownloadProgress {
                        downloaded: completed_bytes,
                        total: total_expected.max(completed_bytes),
                        percent,
                        model_id: model_id.clone(),
                    },
                );
                continue;
            }
        }

        log::info!(
            "Downloading STT model '{}' file '{}' from {}",
            spec.id,
            file.filename,
            file.url
        );

        let base_bytes = completed_bytes;
        let downloaded = crate::downloads::download_verified_file(
            file.url,
            &dest,
            Some(file.sha256),
            false,
            &state.download_cancelled,
            |dl, tot, _| {
                let agg_downloaded = base_bytes.saturating_add(dl);
                let agg_total = if spec.files.len() == 1 && tot > 0 {
                    tot
                } else {
                    total_expected.max(agg_downloaded)
                };
                let percent = if agg_total > 0 {
                    ((agg_downloaded as f64 / agg_total as f64) * 100.0).min(100.0) as u32
                } else {
                    0
                };
                let _ = app.emit(
                    "whisper-download-progress",
                    DownloadProgress {
                        downloaded: agg_downloaded,
                        total: agg_total,
                        percent,
                        model_id: model_id.clone(),
                    },
                );
            },
        )
        .await?;

        completed_bytes = completed_bytes.saturating_add(downloaded);
    }

    log::info!(
        "STT model '{}' downloaded and SHA-256 verified ({} files, {} bytes)",
        spec.id,
        spec.files.len(),
        completed_bytes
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

fn normalize_for_prompt_compare(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_whitespace()
                && !matches!(
                    c,
                    '。' | '、'
                        | '！'
                        | '？'
                        | '!'
                        | '?'
                        | '.'
                        | ','
                        | '…'
                        | '・'
                        | '-'
                        | 'ー'
                        | '〜'
                        | '~'
                        | '「'
                        | '」'
                        | '『'
                        | '』'
                        | '（'
                        | '）'
                        | '('
                        | ')'
                        | '['
                        | ']'
                        | '【'
                        | '】'
                )
        })
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn char_levenshtein_similarity(a: &str, b: &str) -> f64 {
    let a_chars: Vec<char> = a.chars().collect();
    let b_chars: Vec<char> = b.chars().collect();
    let max_len = a_chars.len().max(b_chars.len());
    if max_len == 0 {
        return 1.0;
    }
    let mut prev: Vec<usize> = (0..=b_chars.len()).collect();
    let mut curr: Vec<usize> = vec![0; b_chars.len() + 1];
    for (i, &ac) in a_chars.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &bc) in b_chars.iter().enumerate() {
            let cost = usize::from(ac != bc);
            curr[j + 1] = (curr[j] + 1)
                .min(prev[j + 1] + 1)
                .min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    1.0 - (prev[b_chars.len()] as f64 / max_len as f64)
}

/// Detect when Whisper hallucinates all or most of its own `initial_prompt`
/// (common on silence, mic noise, or very quiet speech on smaller models).
pub fn is_prompt_echo_hallucination(output: &str, initial_prompt: Option<&str>) -> bool {
    let Some(prompt_raw) = initial_prompt else {
        return false;
    };
    let norm_out = normalize_for_prompt_compare(output);
    let norm_prompt = normalize_for_prompt_compare(prompt_raw);
    let out_len = norm_out.chars().count();
    let prompt_len = norm_prompt.chars().count();
    if out_len == 0 || prompt_len == 0 {
        return false;
    }

    // 1. Exact echo of the entire prompt or prompt echoed as prefix of output
    if norm_out == norm_prompt || (prompt_len >= 4 && norm_out.starts_with(&norm_prompt)) {
        return true;
    }

    // 2. Output is a substantial prefix of the prompt (e.g. Whisper stopped halfway through echoing the header)
    if out_len >= 4
        && norm_prompt.starts_with(&norm_out)
        && (out_len as f64 / prompt_len as f64) >= 0.55
    {
        return true;
    }

    let prompt_sections: Vec<String> = prompt_raw
        .split(['。', '\n'])
        .map(normalize_for_prompt_compare)
        .filter(|t| t.chars().count() >= 2)
        .collect();

    // If the learner spoke a single non-leading sentence/focus phrase from the prompt
    // (even if it contains commas like "すみません、アイスコーヒーをひとつください。"),
    // do not treat it as a prompt-echo hallucination.
    if prompt_sections.len() >= 2
        && prompt_sections[1..]
            .iter()
            .any(|section| *section == norm_out)
    {
        return false;
    }

    let prompt_terms: Vec<String> = prompt_raw
        .split(['。', '、', '\n', ','])
        .map(normalize_for_prompt_compare)
        .filter(|t| t.chars().count() >= 2)
        .collect();

    let matches_single_non_leading_term = prompt_terms.len() >= 2
        && prompt_terms[1..]
            .iter()
            .any(|term| *term == norm_out);

    // 3. Near-match echo of the full prompt (e.g. 1-2 character variation)
    if out_len >= 4
        && !matches_single_non_leading_term
        && char_levenshtein_similarity(&norm_out, &norm_prompt) >= 0.72
    {
        return true;
    }

    // 4. Output is solely a concatenation of 2+ distinct prompt clauses/terms
    if prompt_terms.len() >= 2 {
        let mut remaining = norm_out.clone();
        let mut matched_terms = 0usize;
        for term in &prompt_terms {
            if remaining.contains(term) {
                remaining = remaining.replacen(term, "", 1);
                matched_terms += 1;
            }
        }
        if matched_terms >= 2 && remaining.chars().count() <= 1 {
            return true;
        }
    }

    false
}

/// Filter common Whisper Japanese hallucinations, collapse consecutive exact
/// duplicate sentences, and optionally reject outputs that echo `initial_prompt`.
/// Pass `allow_prompt_match = true` (e.g. in Shadow Mode) when the learner is
/// intentionally speaking phrases that appear in `initial_prompt`.
pub fn filter_whisper_hallucination_with_options(
    raw: &str,
    initial_prompt: Option<&str>,
    allow_prompt_match: bool,
) -> String {
    let prompt_for_echo = if allow_prompt_match {
        None
    } else {
        initial_prompt
    };
    let cleaned = strip_bracketed_non_speech(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() || strip_edge_punctuation(trimmed).is_empty() {
        return String::new();
    }

    if is_known_hallucination_phrase(trimmed)
        || is_prompt_echo_hallucination(trimmed, prompt_for_echo)
    {
        return String::new();
    }

    let sentences = split_sentences_preserving_terminators(trimmed);
    let mut kept: Vec<String> = Vec::with_capacity(sentences.len());
    let mut last_norm: Option<String> = None;

    for sentence in sentences {
        if is_known_hallucination_phrase(&sentence)
            || is_prompt_echo_hallucination(&sentence, prompt_for_echo)
        {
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
    if strip_edge_punctuation(&joined).is_empty()
        || is_prompt_echo_hallucination(&joined, prompt_for_echo)
    {
        String::new()
    } else {
        joined
    }
}

/// Filter common Whisper Japanese hallucinations, collapse consecutive exact
/// duplicate sentences, and reject outputs that echo `initial_prompt`.
pub fn filter_whisper_hallucination_with_prompt(
    raw: &str,
    initial_prompt: Option<&str>,
) -> String {
    filter_whisper_hallucination_with_options(raw, initial_prompt, false)
}

/// Filter common Whisper Japanese hallucinations and collapse consecutive exact
/// duplicate sentences (e.g. "よろしくお願いします。よろしくお願いします。").
pub fn filter_whisper_hallucination(raw: &str) -> String {
    filter_whisper_hallucination_with_prompt(raw, None)
}

/// Transcribe 16 kHz mono f32 PCM audio directly in Rust using the pre-loaded
/// reusable `WhisperState`, returning both filtered text and token-level `AsrConfidence`.
pub async fn transcribe_pcm_with_confidence(
    state: &WhisperModelState,
    audio_data: Vec<f32>,
    language: Option<String>,
    initial_prompt: Option<String>,
    allow_prompt_match: bool,
) -> Result<TranscriptionResult, String> {
    if audio_data.is_empty() {
        return Err("No audio data provided".to_string());
    }

    if !state.is_loaded() {
        return Err("Whisper model not loaded. Call load_whisper_model first.".to_string());
    }

    if pcm_active_rms(&audio_data) < MIN_SPEECH_RMS {
        log::info!(
            "Skipping Whisper transcription for near-silent audio ({} samples)",
            audio_data.len()
        );
        return Ok(TranscriptionResult {
            text: String::new(),
            confidence: None,
        });
    }

    let lang = language.unwrap_or_else(|| "ja".to_string());
    let prompt = normalize_initial_prompt(initial_prompt.as_deref());
    let logical_processors = crate::tts_manager::logical_cpu_cores() as usize;
    let thread_count = state.effective_cpu_threads() as i32;
    let audio_duration_ms = (audio_data.len() as u64 * 1000) / 16000;
    log::info!(
        "Transcribing {} samples ({:.1}s) with language={}, prompt_chars={}, allow_prompt_match={} using {}/{} threads",
        audio_data.len(),
        audio_data.len() as f64 / 16000.0,
        lang,
        prompt.as_ref().map(|p| p.chars().count()).unwrap_or(0),
        allow_prompt_match,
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

        let (transcription_result, backend_used) = match loaded {
            LoadedSttEngine::ReazonSpeech {
                model_id,
                backend,
                recognizer,
            } => {
                let backend_label = backend.clone();
                let opts = crate::reazon::ReazonDecodeOptions {
                    method: crate::reazon::DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
                    pad_silence_ms: 400,
                    ..Default::default()
                };
                match recognizer.transcribe(&audio_data, opts) {
                    Ok(result) => {
                        log::info!(
                            "ReazonSpeech transcription completed: model={}, backend={}, chars={}, low_confidence={:?}",
                            model_id,
                            backend_label,
                            result.text.chars().count(),
                            result.confidence.as_ref().map(|c| c.low_confidence)
                        );
                        (Ok(result), backend_label)
                    }
                    Err(e) => (Err(e), backend_label),
                }
            }
            LoadedSttEngine::Whisper {
                model_id,
                backend,
                context,
                state: whisper_state,
            } => {
                let backend_label = backend.clone();
                let token_eot = context.token_eot();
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

                if let Err(e) = whisper_state.full(params, &audio_data) {
                    return (Err(format!("Transcription failed: {e}")), backend_label);
                }

                let mut text = String::new();
                let mut raw_tokens: Vec<RawTokenPiece> = Vec::new();
                let mut no_speech_sum = 0.0_f32;
                let mut kept_segments = 0usize;

                for segment in whisper_state.as_iter() {
                    let no_speech_prob = segment.no_speech_probability();
                    if no_speech_prob >= MAX_SEGMENT_NO_SPEECH_PROB {
                        continue;
                    }
                    kept_segments += 1;
                    no_speech_sum += no_speech_prob;
                    text.push_str(&segment.to_string());

                    let n_tokens = segment.n_tokens();
                    for token_idx in 0..n_tokens {
                        if let Some(token) = segment.get_token(token_idx) {
                            let token_id = token.token_id();
                            if token_id >= token_eot {
                                continue;
                            }
                            if let Ok(bytes) = token.to_bytes() {
                                if !bytes.is_empty() {
                                    raw_tokens.push(RawTokenPiece {
                                        token_id,
                                        bytes: bytes.to_vec(),
                                        prob: token.token_probability(),
                                    });
                                }
                            }
                        }
                    }
                }

                let raw = text.trim();
                let filtered = filter_whisper_hallucination_with_options(
                    raw,
                    prompt.as_deref(),
                    allow_prompt_match,
                );
                let avg_no_speech_prob = if kept_segments > 0 {
                    no_speech_sum / kept_segments as f32
                } else {
                    0.0
                };
                let confidence = if filtered.is_empty() {
                    None
                } else {
                    compute_asr_confidence(&raw_tokens, token_eot, avg_no_speech_prob)
                };

                log::info!(
                    "Whisper transcription completed: model={}, backend={}, raw_chars={}, filtered_chars={}, low_confidence={:?}",
                    model_id,
                    backend_label,
                    raw.chars().count(),
                    filtered.chars().count(),
                    confidence.as_ref().map(|c| c.low_confidence)
                );
                (
                    Ok(TranscriptionResult {
                        text: filtered,
                        confidence,
                    }),
                    backend_label,
                )
            }
        };
        (transcription_result, backend_used)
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

/// Transcribe 16 kHz mono f32 PCM audio directly in Rust using the pre-loaded
/// reusable `WhisperState`, avoiding Base64 encoding/decoding round-trips.
pub async fn transcribe_pcm(
    state: &WhisperModelState,
    audio_data: Vec<f32>,
    language: Option<String>,
    initial_prompt: Option<String>,
) -> Result<String, String> {
    transcribe_pcm_with_confidence(state, audio_data, language, initial_prompt, false)
        .await
        .map(|res| res.text)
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
    match spec.engine {
        SttEngineKind::ReazonSpeech => {
            if path.exists() {
                tokio::fs::remove_dir_all(&path)
                    .await
                    .map_err(|e| format!("Failed to delete model directory: {e}"))?;
                log::info!("STT model '{}' deleted", spec.id);
            }
        }
        SttEngineKind::Whisper => {
            if path.exists() {
                tokio::fs::remove_file(&path)
                    .await
                    .map_err(|e| format!("Failed to delete model: {e}"))?;
                log::info!("Whisper model '{}' deleted", spec.id);
            }
        }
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
    fn default_whisper_threads_leave_headroom_for_voicevox_and_os() {
        // Formula: (logical - physical - 1).clamp(min(2, physical), physical)
        assert_eq!(default_whisper_cpu_threads_for(4, 8), 3);
        assert_eq!(default_whisper_cpu_threads_for(6, 12), 5);
        assert_eq!(default_whisper_cpu_threads_for(8, 16), 7);
        assert_eq!(default_whisper_cpu_threads_for(2, 4), 2);
        // Non-SMT systems still get safe >=2 threads (up to physical cores)
        assert_eq!(default_whisper_cpu_threads_for(4, 4), 2);
        assert_eq!(default_whisper_cpu_threads_for(8, 8), 2);
        // Single-core systems never panic on clamp
        assert_eq!(default_whisper_cpu_threads_for(1, 1), 1);
        assert_eq!(default_whisper_cpu_threads_for(1, 2), 1);
    }

    #[test]
    fn resolve_whisper_threads_applies_and_clamps_manual_overrides() {
        assert_eq!(resolve_whisper_cpu_threads(None, 4, 8), 3);
        assert_eq!(resolve_whisper_cpu_threads(Some(0), 4, 8), 3);
        assert_eq!(resolve_whisper_cpu_threads(Some(2), 4, 8), 2);
        assert_eq!(resolve_whisper_cpu_threads(Some(4), 4, 8), 4);
        assert_eq!(resolve_whisper_cpu_threads(Some(8), 4, 8), 8);
        assert_eq!(resolve_whisper_cpu_threads(Some(32), 4, 8), 8);

        let state = WhisperModelState::new();
        assert_eq!(state.configured_cpu_threads(), None);
        state.set_configured_cpu_threads(Some(2));
        assert_eq!(state.configured_cpu_threads(), Some(2));
        assert_eq!(state.effective_cpu_threads(), 2);
        state.set_configured_cpu_threads(None);
        assert_eq!(state.configured_cpu_threads(), None);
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
        assert!(find_model_spec("reazonspeech-k2-v2").is_some());
        assert!(find_model_spec("base").is_some());
        assert!(find_model_spec("small-q5_1").is_some());
        assert!(find_model_spec("small").is_some());
        assert!(find_model_spec("large-v3-turbo-q5_0").is_some());
        assert!(find_model_spec("nonexistent").is_none());
        assert_eq!(default_model_spec().id, "small");
        for spec in WHISPER_MODEL_CATALOG {
            assert!(!spec.files.is_empty(), "model {} must list artifact files", spec.id);
            assert_eq!(spec.sha256.len(), 64, "model {} must pin 64-char sha256", spec.id);
            assert!(
                spec.sha256.chars().all(|c| c.is_ascii_hexdigit()),
                "model {} sha256 must be hex",
                spec.id
            );
            for file in spec.files {
                assert_eq!(
                    file.sha256.len(),
                    64,
                    "model {} file {} must pin 64-char sha256",
                    spec.id,
                    file.filename
                );
                assert!(
                    file.sha256.chars().all(|c| c.is_ascii_hexdigit()),
                    "model {} file {} sha256 must be hex",
                    spec.id,
                    file.filename
                );
            }
        }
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

    #[test]
    fn prompt_echo_filter_rejects_prompt_hallucinations_while_preserving_real_speech() {
        let prompt = Some("カフェで注文。ガン。アイスコーヒー、予約、ひとつください。");
        assert_eq!(
            filter_whisper_hallucination_with_prompt(
                "カフェで注文。ガン。アイスコーヒー、予約、ひとつください。",
                prompt
            ),
            ""
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt(
                "カフェの注文、ガン、アイスコーヒー、予約、ひとつください",
                prompt
            ),
            ""
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt("カフェで注文。アイスコーヒー、予約。", prompt),
            ""
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt("病院で診察。", Some("病院で診察。田中。")),
            ""
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt(
                "すみません、アイスコーヒーをひとつください。",
                prompt
            ),
            "すみません、アイスコーヒーをひとつください。"
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt("ひとつください。", prompt),
            "ひとつください。"
        );
        assert_eq!(
            filter_whisper_hallucination_with_prompt("こんにちは。", prompt),
            "こんにちは。"
        );
        assert!(pcm_rms(&vec![0.0; 1600]) < MIN_SPEECH_RMS);
        assert!(pcm_rms(&vec![0.02; 1600]) > MIN_SPEECH_RMS);
    }

    #[test]
    fn shadow_mode_preserves_exact_focus_phrase_matches_while_filtering_hallucinations() {
        let shadow_prompt = Some("カフェで注文。すみません、アイスコーヒーをひとつください。");
        // With allow_prompt_match = true (Shadow Mode), exact match of focusPhrase or full prompt is preserved.
        assert_eq!(
            filter_whisper_hallucination_with_options(
                "すみません、アイスコーヒーをひとつください。",
                shadow_prompt,
                true
            ),
            "すみません、アイスコーヒーをひとつください。"
        );
        assert_eq!(
            filter_whisper_hallucination_with_options(
                "カフェで注文。すみません、アイスコーヒーをひとつください。",
                shadow_prompt,
                true
            ),
            "カフェで注文。すみません、アイスコーヒーをひとつください。"
        );
        // Broadcast hallucinations and non-speech tags are still filtered in Shadow Mode.
        assert_eq!(
            filter_whisper_hallucination_with_options("ご視聴ありがとうございました。", shadow_prompt, true),
            ""
        );
        assert_eq!(
            filter_whisper_hallucination_with_options("[BLANK_AUDIO]", shadow_prompt, true),
            ""
        );
        // Even with allow_prompt_match = false, speaking a single non-leading focusPhrase is preserved.
        assert_eq!(
            filter_whisper_hallucination_with_options(
                "すみません、アイスコーヒーをひとつください。",
                shadow_prompt,
                false
            ),
            "すみません、アイスコーヒーをひとつください。"
        );
    }

    #[test]
    fn active_rms_preserves_quiet_padded_speech_and_rejects_silence_or_clicks() {
        // 384ms pre-roll silence (6144 samples) + 300ms quiet speech at 0.003 (4800 samples) + 2000ms trailing silence (32000 samples)
        let mut padded_quiet = vec![0.0_f32; 6144];
        padded_quiet.extend(std::iter::repeat(0.003_f32).take(4800));
        padded_quiet.extend(std::iter::repeat(0.0_f32).take(32000));

        // Whole-buffer RMS is diluted below MIN_SPEECH_RMS by the silence padding...
        assert!(pcm_rms(&padded_quiet) < MIN_SPEECH_RMS);
        // ...but active-frame RMS preserves the quiet utterance.
        assert!(pcm_active_rms(&padded_quiet) >= MIN_SPEECH_RMS);

        // Pure silence and low background hiss stay below MIN_SPEECH_RMS.
        assert!(pcm_active_rms(&vec![0.0_f32; 16000]) < MIN_SPEECH_RMS);
        assert!(pcm_active_rms(&vec![0.0005_f32; 16000]) < MIN_SPEECH_RMS);

        // Single 32ms click in silence is rejected because fewer than 3 frames have energy.
        let mut single_click = vec![0.0_f32; 16000];
        for s in &mut single_click[1024..1536] {
            *s = 0.05;
        }
        assert!(pcm_active_rms(&single_click) < MIN_SPEECH_RMS);
    }

    #[test]
    fn asr_confidence_groups_multibyte_utf8_and_skips_special_tokens() {
        let token_eot = 50257;
        // "日本" in UTF-8: 日 = [0xE6, 0x97, 0xA5], 本 = [0xE6, 0x9C, 0xAC]
        // Split "日" across 3 byte tokens where leading byte has low prob 0.20 and continuation bytes have 0.99.
        let tokens = vec![
            RawTokenPiece { token_id: 10, bytes: vec![0xE6], prob: 0.20 },
            RawTokenPiece { token_id: 11, bytes: vec![0x97], prob: 0.99 },
            RawTokenPiece { token_id: 12, bytes: vec![0xA5], prob: 0.99 },
            RawTokenPiece { token_id: 13, bytes: "本".as_bytes().to_vec(), prob: 0.92 },
            // Special EOT / timestamp tokens must be ignored.
            RawTokenPiece { token_id: token_eot, bytes: b"<|endoftext|>".to_vec(), prob: 0.01 },
            RawTokenPiece { token_id: token_eot + 5, bytes: b"<|0.00|>".to_vec(), prob: 0.02 },
        ];

        let conf = compute_asr_confidence(&tokens, token_eot, 0.12).expect("confidence");
        assert!(conf.low_confidence);
        assert!((conf.min_token_prob - 0.20).abs() < 1e-4);
        assert!((conf.no_speech_prob - 0.12).abs() < 1e-4);
        assert_eq!(conf.low_confidence_spans.len(), 1);
        assert_eq!(conf.low_confidence_spans[0].text, "日");
        assert!((conf.low_confidence_spans[0].prob - 0.20).abs() < 1e-4);
    }

    #[test]
    fn asr_confidence_distinguishes_high_and_low_confidence_thresholds() {
        let token_eot = 50257;
        let high_tokens = vec![
            RawTokenPiece { token_id: 1, bytes: "こんにちは".as_bytes().to_vec(), prob: 0.95 },
            RawTokenPiece { token_id: 2, bytes: "。".as_bytes().to_vec(), prob: 0.90 },
        ];
        let high_conf = compute_asr_confidence(&high_tokens, token_eot, 0.05).expect("high");
        assert!(!high_conf.low_confidence);
        assert!(high_conf.low_confidence_spans.is_empty());
        assert!(high_conf.avg_logprob > ASR_LOW_CONFIDENCE_AVG_LOGPROB);
        assert!(high_conf.min_token_prob >= ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB);

        // avg_logprob < -0.65 (prob ~0.50 -> ln(0.50) = -0.693 < -0.65) triggers low_confidence
        // even when min_token_prob (0.50) >= ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB (0.35).
        let medium_low_tokens = vec![
            RawTokenPiece { token_id: 1, bytes: "えっと".as_bytes().to_vec(), prob: 0.50 },
            RawTokenPiece { token_id: 2, bytes: "あの".as_bytes().to_vec(), prob: 0.50 },
        ];
        let med_conf = compute_asr_confidence(&medium_low_tokens, token_eot, 0.20).expect("med");
        assert!(med_conf.low_confidence);
        assert!(med_conf.avg_logprob < ASR_LOW_CONFIDENCE_AVG_LOGPROB);
        assert!(med_conf.min_token_prob >= ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB);
        assert!(med_conf.low_confidence_spans.is_empty());
    }
}
