use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SampleRate, SizedSample};
use rubato::{FftFixedIn, Resampler};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::whisper::WhisperModelState;

pub(crate) const TARGET_SAMPLE_RATE: u32 = 16000;
const VAD_FRAME_MS: u32 = 32; // Silero v3 at 16kHz expects 512 samples = 32ms

const SPEECH_THRESHOLD: f32 = 0.5;
const SILENCE_THRESHOLD: f32 = 0.35;
const SPEECH_PAD_MS: u64 = 384;
const MIN_SPEECH_MS: u64 = 300;
/// End segment after this much clear silence (VAD prob < SILENCE_THRESHOLD)
const MAX_SILENCE_MS: u64 = 800;
/// Hard cutoff: end segment if no speech frame (prob > SPEECH_THRESHOLD) for this long,
/// even if ambient noise keeps the VAD in the "unknown" zone (0.35–0.6).
const MAX_NO_SPEECH_MS: u64 = 2000;
const MAX_SPEECH_S: u64 = 30;
const MAX_SPEECH_SAMPLES: usize = MAX_SPEECH_S as usize * TARGET_SAMPLE_RATE as usize;
/// Fraction of samples at or above `MIC_CLIPPING_PEAK_THRESHOLD` to flag a turn as clipping (0.2%).
const CLIPPING_RATIO_THRESHOLD: f32 = 0.002;

/// Consecutive speech frames required before committing to speech onset
const ONSET_FRAMES: u32 = 3; // 3 × 30ms = 90ms of continuous speech
/// Minimum RMS energy to even bother running VAD (filters digital silence only)
const ENERGY_GATE: f32 = 0.0002;
/// Minimum fraction of speech frames in a segment to accept it for transcription
const MIN_SPEECH_RATIO: f32 = 0.15;

const RESAMPLER_CHUNK: usize = 1024;
const AMPLITUDE_INTERVAL_MS: u64 = 50;
const MIC_MONITOR_INTERVAL_MS: u64 = 50;
const MIC_CLIPPING_PEAK_THRESHOLD: f32 = 0.98;
const SELECTED_INPUT_DEVICE_FILE: &str = "audio_input_device.txt";
const MAX_VOICE_LOG_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB per log file, 1 rotated backup

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RecordingMode {
    #[default]
    Automatic,
    PushToTalk,
}

#[derive(Clone, Serialize)]
struct EmptyPayload {}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioSegmentPayload {
    audio_base64: String,
    sample_rate: u32,
}

#[derive(Clone, Serialize)]
struct AmplitudePayload {
    level: f32,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptionPayload {
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    confidence: Option<crate::whisper::AsrConfidence>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioQualityPayload {
    clipping_ratio: f32,
    is_clipping: bool,
}

#[derive(Clone, Serialize)]
struct ErrorPayload {
    message: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AudioInputDeviceInfo {
    pub name: String,
    pub is_default: bool,
    pub is_monitor: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MicLevelPayload {
    pub rms: f32,
    pub peak: f32,
    pub db: f32,
    pub clipping: bool,
    pub device_name: String,
    pub fell_back_to_default: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub noise_floor_db: Option<f32>,
}

enum SegmentSink {
    /// Keep PCM inside Rust and transcribe directly via the reusable local WhisperState.
    LocalWhisper(tokio::sync::mpsc::UnboundedSender<Vec<f32>>),
    /// Cloud transcription path (e.g. OpenAI Whisper API): emit Base64 PCM to the WebView.
    WebViewBase64,
}

// ── Managed state ───────────────────────────────────────────────────────────

pub struct VoiceSessionState {
    handle: Mutex<Option<SessionHandle>>,
    monitor: Mutex<Option<SessionHandle>>,
    selected_device: Mutex<Option<String>>,
    paused: Arc<AtomicBool>,
    push_to_talk_active: Arc<AtomicBool>,
    initial_prompt: Arc<Mutex<Option<String>>>,
}

impl VoiceSessionState {
    pub fn new() -> Self {
        Self {
            handle: Mutex::new(None),
            monitor: Mutex::new(None),
            selected_device: Mutex::new(None),
            paused: Arc::new(AtomicBool::new(false)),
            push_to_talk_active: Arc::new(AtomicBool::new(false)),
            initial_prompt: Arc::new(Mutex::new(None)),
        }
    }

    pub fn is_session_running(&self) -> bool {
        self.handle
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some()
    }

    pub fn stop_monitor_sync(&self) {
        if let Ok(mut lock) = self.monitor.lock() {
            if let Some(mut handle) = lock.take() {
                handle.shutdown.store(true, Ordering::SeqCst);
                if let Some(w) = handle.worker.take() {
                    let _ = w.join();
                }
                log::info!("Mic monitor stopped");
            }
        }
    }

    /// Stop any running voice session or mic monitor. Called on app exit.
    pub fn shutdown(&self) {
        self.stop_monitor_sync();
        self.push_to_talk_active.store(false, Ordering::SeqCst);
        if let Ok(mut lock) = self.handle.lock() {
            if let Some(mut handle) = lock.take() {
                handle.shutdown.store(true, Ordering::SeqCst);
                if let Some(w) = handle.worker.take() {
                    let _ = w.join();
                }
                log::info!("Voice session shut down on exit");
            }
        }
    }
}

struct SessionHandle {
    shutdown: Arc<AtomicBool>,
    worker_exited: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl Drop for SessionHandle {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
        if let Some(h) = self.worker.take() {
            let _ = h.join();
        }
    }
}

// ── Frame resampler ─────────────────────────────────────────────────────────

pub(crate) struct FrameResampler {
    resampler: Option<FftFixedIn<f32>>,
    chunk_in: usize,
    in_buf: Vec<f32>,
    frame_samples: usize,
    pending: Vec<f32>,
}

impl FrameResampler {
    pub(crate) fn try_new(in_hz: usize, out_hz: usize, frame_dur: Duration) -> Result<Self, String> {
        let frame_samples = ((out_hz as f64 * frame_dur.as_secs_f64()).round()) as usize;
        if in_hz == 0 || out_hz == 0 || frame_samples == 0 {
            return Err(format!(
                "Invalid audio resampler parameters: in_hz={in_hz}, out_hz={out_hz}, frame_samples={frame_samples}"
            ));
        }

        let chunk_in = RESAMPLER_CHUNK;
        let resampler = if in_hz != out_hz {
            Some(
                FftFixedIn::<f32>::new(in_hz, out_hz, chunk_in, 1, 1).map_err(|e| {
                    format!("Failed to create audio resampler ({in_hz}Hz -> {out_hz}Hz): {e}")
                })?,
            )
        } else {
            None
        };

        Ok(Self {
            resampler,
            chunk_in,
            in_buf: Vec::with_capacity(chunk_in),
            frame_samples,
            pending: Vec::with_capacity(frame_samples),
        })
    }

    pub(crate) fn new(in_hz: usize, out_hz: usize, frame_dur: Duration) -> Self {
        Self::try_new(in_hz, out_hz, frame_dur).unwrap_or_else(|err| {
            log::error!("{err}; falling back to passthrough frame chunker");
            let frame_samples = (((out_hz as f64) * frame_dur.as_secs_f64()).round() as usize).max(1);
            Self {
                resampler: None,
                chunk_in: RESAMPLER_CHUNK,
                in_buf: Vec::new(),
                frame_samples,
                pending: Vec::with_capacity(frame_samples),
            }
        })
    }

    pub(crate) fn push(&mut self, mut src: &[f32], mut emit: impl FnMut(&[f32])) {
        if self.resampler.is_none() {
            self.emit_frames(src, &mut emit);
            return;
        }

        while !src.is_empty() {
            let space = self.chunk_in - self.in_buf.len();
            let take = space.min(src.len());
            self.in_buf.extend_from_slice(&src[..take]);
            src = &src[take..];

            if self.in_buf.len() == self.chunk_in {
                if let Ok(out) = self
                    .resampler
                    .as_mut()
                    .unwrap()
                    .process(&[&self.in_buf[..]], None)
                {
                    self.emit_frames(&out[0], &mut emit);
                }
                self.in_buf.clear();
            }
        }
    }

    pub(crate) fn flush(&mut self, mut emit: impl FnMut(&[f32])) {
        if let Some(ref mut resampler) = self.resampler {
            if !self.in_buf.is_empty() {
                self.in_buf.resize(self.chunk_in, 0.0);
                if let Ok(out) = resampler.process(&[&self.in_buf[..]], None) {
                    self.emit_frames(&out[0], &mut emit);
                }
                self.in_buf.clear();
            }
        }
        if !self.pending.is_empty() {
            self.pending.resize(self.frame_samples, 0.0);
            emit(&self.pending);
            self.pending.clear();
        }
    }

    fn emit_frames(&mut self, mut data: &[f32], emit: &mut impl FnMut(&[f32])) {
        while !data.is_empty() {
            let space = self.frame_samples - self.pending.len();
            let take = space.min(data.len());
            self.pending.extend_from_slice(&data[..take]);
            data = &data[take..];

            if self.pending.len() == self.frame_samples {
                emit(&self.pending);
                self.pending.clear();
            }
        }
    }
}

fn rotated_log_path(log_path: &Path) -> PathBuf {
    let mut name = log_path
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "tama-voice.log".into());
    name.push(".1");
    log_path.with_file_name(name)
}

/// Append a diagnostic line to `log_path`, rotating to `<log_path>.1` once the
/// file reaches `max_bytes`. Never logs user transcripts or secrets.
fn append_rotating_log(log_path: &Path, max_bytes: u64, msg: &str) {
    if let Some(parent) = log_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }

    if let Ok(meta) = std::fs::metadata(log_path) {
        if meta.len() >= max_bytes {
            let backup = rotated_log_path(log_path);
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(log_path, &backup);
        }
    }

    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)
    {
        let _ = writeln!(f, "{}", msg);
        let _ = f.flush();
    }
}

fn voice_log_path(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_log_dir()
        .ok()
        .map(|dir| dir.join("tama-voice.log"))
}

fn diag_log(app: &AppHandle, msg: &str) {
    if let Some(path) = voice_log_path(app) {
        append_rotating_log(&path, MAX_VOICE_LOG_BYTES, msg);
    }
}

fn extend_pre_speech_ring(pre_speech_ring: &mut Vec<f32>, frame: &[f32], pad_frames: usize) {
    pre_speech_ring.extend_from_slice(frame);
    if pre_speech_ring.len() > pad_frames {
        let excess = pre_speech_ring.len() - pad_frames;
        pre_speech_ring.drain(..excess);
    }
}

fn build_typed_input_stream<T>(
    device: &cpal::Device,
    config: &cpal::StreamConfig,
    channels: usize,
    tx: mpsc::Sender<Vec<f32>>,
    error_app: Option<AppHandle>,
) -> Result<cpal::Stream, cpal::BuildStreamError>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    device.build_input_stream(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            let _ = tx.send(downmix_samples(data, channels));
        },
        move |err| {
            let message = format!("Audio stream error: {err}");
            log::error!("{}", message);
            if let Some(ref app) = error_app {
                let _ = app.emit("voice-error", ErrorPayload { message });
            }
        },
        None,
    )
}

fn downmix_samples<T>(data: &[T], channels: usize) -> Vec<f32>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    if channels == 1 {
        return data
            .iter()
            .map(|sample| sample.to_sample::<f32>())
            .collect();
    }

    data.chunks_exact(channels)
        .map(|frame| {
            frame
                .iter()
                .map(|sample| sample.to_sample::<f32>())
                .sum::<f32>()
                / channels as f32
        })
        .collect()
}

pub fn is_likely_monitor_source(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.contains(".monitor")
        || lower.starts_with("monitor of ")
        || lower.contains(" monitor")
        || lower.contains("stereo mix")
        || lower.contains("loopback")
}

pub fn dedupe_and_sort_input_devices(
    raw_names: Vec<String>,
    default_name: Option<&str>,
) -> Vec<AudioInputDeviceInfo> {
    let mut seen = std::collections::HashSet::new();
    let mut devices = Vec::new();
    let default_trimmed = default_name.map(str::trim).filter(|s| !s.is_empty());

    for raw in raw_names {
        let name = raw.trim().to_string();
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        let is_default = default_trimmed.map(|d| d == name).unwrap_or(false);
        let is_monitor = is_likely_monitor_source(&name);
        devices.push(AudioInputDeviceInfo {
            name,
            is_default,
            is_monitor,
        });
    }

    devices.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.is_monitor.cmp(&b.is_monitor))
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });

    devices
}

/// Compute the fraction of samples at or above `MIC_CLIPPING_PEAK_THRESHOLD`.
pub fn compute_clipping_ratio(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let clipped = samples
        .iter()
        .filter(|&&sample| sample.abs() >= MIC_CLIPPING_PEAK_THRESHOLD)
        .count();
    clipped as f32 / samples.len() as f32
}

const NOISE_FLOOR_FRAME_MS: usize = 32;
const NOISE_FLOOR_WINDOW_FRAMES: usize = 96; // ~3.07 s rolling history at 32 ms/frame
const NOISE_FLOOR_PERCENTILE: f32 = 0.20;
const NOISE_FLOOR_SMOOTH_ALPHA: f32 = 0.25;
const NOISE_FLOOR_MIN_DB: f32 = -60.0;

fn rms_to_dbfs_clamped(rms: f32) -> f32 {
    if !rms.is_finite() || rms <= 0.0 {
        return NOISE_FLOOR_MIN_DB;
    }
    (20.0 * rms.max(1e-6).log10()).clamp(NOISE_FLOOR_MIN_DB, 0.0)
}

/// Estimate background noise floor (dBFS) from the 20th percentile of 32 ms frame RMS values.
/// Returns `None` when no finite frame values are available (never returns `NaN`).
pub fn compute_noise_floor_db_from_frame_rms(frame_rms: &[f32]) -> Option<f32> {
    let mut vals: Vec<f32> = frame_rms
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v >= 0.0)
        .collect();
    if vals.is_empty() {
        return None;
    }
    vals.sort_by(|a, b| a.total_cmp(b));
    let idx = (((vals.len() - 1) as f32) * NOISE_FLOOR_PERCENTILE)
        .round()
        .clamp(0.0, (vals.len() - 1) as f32) as usize;
    Some(rms_to_dbfs_clamped(vals[idx]))
}

/// Stateful rolling estimator for microphone noise floor (dBFS) computed from 32 ms frame RMS
/// values using a 20th-percentile window with exponential smoothing.
pub struct NoiseFloorTracker {
    frame_samples: usize,
    pending: Vec<f32>,
    history: std::collections::VecDeque<f32>,
    smoothed_db: Option<f32>,
}

impl NoiseFloorTracker {
    pub fn new(sample_rate: u32) -> Self {
        let frame_samples = ((sample_rate as usize) * NOISE_FLOOR_FRAME_MS / 1000).max(1);
        Self {
            frame_samples,
            pending: Vec::with_capacity(frame_samples),
            history: std::collections::VecDeque::with_capacity(NOISE_FLOOR_WINDOW_FRAMES),
            smoothed_db: None,
        }
    }

    pub fn push_samples(&mut self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        self.pending.extend_from_slice(samples);
        let mut updated = false;
        while self.pending.len() >= self.frame_samples {
            let drain: Vec<f32> = self.pending.drain(..self.frame_samples).collect();
            let (rms, _peak, _db, _clip) = compute_audio_level(&drain);
            if rms.is_finite() {
                if self.history.len() >= NOISE_FLOOR_WINDOW_FRAMES {
                    self.history.pop_front();
                }
                self.history.push_back(rms);
                updated = true;
            }
        }
        if updated {
            let snapshot: Vec<f32> = self.history.iter().copied().collect();
            if let Some(raw_db) = compute_noise_floor_db_from_frame_rms(&snapshot) {
                self.smoothed_db = Some(match self.smoothed_db {
                    Some(prev) => {
                        let next = prev + NOISE_FLOOR_SMOOTH_ALPHA * (raw_db - prev);
                        next.clamp(NOISE_FLOOR_MIN_DB, 0.0)
                    }
                    None => raw_db,
                });
            }
        }
    }

    pub fn noise_floor_db(&self) -> Option<f32> {
        self.smoothed_db.filter(|v| v.is_finite())
    }
}

/// Compute `(rms, peak, db, clipping)` for a mono f32 PCM slice.
pub fn compute_audio_level(samples: &[f32]) -> (f32, f32, f32, bool) {
    if samples.is_empty() {
        return (0.0, 0.0, -60.0, false);
    }

    let mut sum_sq = 0.0_f64;
    let mut peak = 0.0_f32;
    for &sample in samples {
        let abs = sample.abs();
        if abs > peak {
            peak = abs;
        }
        let v = sample as f64;
        sum_sq += v * v;
    }

    let rms = (sum_sq / samples.len() as f64).sqrt() as f32;
    let db = (20.0 * rms.max(1e-6).log10()).clamp(-60.0, 0.0);
    let clipping = peak >= MIC_CLIPPING_PEAK_THRESHOLD;
    (rms, peak, db, clipping)
}

fn normalize_device_name(name: Option<&str>) -> Option<String> {
    name.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn selected_input_device_file(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("Failed to get app config dir: {e}"))?;
    Ok(dir.join(SELECTED_INPUT_DEVICE_FILE))
}

fn read_selected_device_from_path(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| normalize_device_name(Some(&raw)))
}

fn write_selected_device_to_path(path: &Path, device: Option<&str>) -> Result<(), String> {
    let normalized = normalize_device_name(device);
    match normalized {
        Some(name) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create config dir: {e}"))?;
            }
            std::fs::write(path, name)
                .map_err(|e| format!("Failed to save selected microphone: {e}"))
        }
        None => {
            if path.exists() {
                std::fs::remove_file(path)
                    .map_err(|e| format!("Failed to clear selected microphone: {e}"))?;
            }
            Ok(())
        }
    }
}

pub(crate) fn sync_selected_device_from_disk(
    app: &AppHandle,
    voice_state: &VoiceSessionState,
) -> Option<String> {
    let configured = selected_input_device_file(app)
        .ok()
        .and_then(|path| read_selected_device_from_path(&path));
    if let Ok(mut guard) = voice_state.selected_device.lock() {
        *guard = configured.clone();
    }
    configured
}

/// Resolve a `cpal::Device` matching `preferred_name`, falling back to the
/// system default input device when unset or disconnected.
/// Returns `(device, fell_back_to_default)`.
pub(crate) fn resolve_input_device(
    host: &cpal::Host,
    preferred_name: Option<&str>,
) -> Result<(cpal::Device, bool), String> {
    if let Some(target) = normalize_device_name(preferred_name) {
        if let Ok(devices) = host.input_devices() {
            for device in devices {
                if device.name().ok().as_deref().map(str::trim) == Some(target.as_str()) {
                    return Ok((device, false));
                }
            }
        }
        log::warn!(
            "Preferred microphone '{}' not found, falling back to system default input device",
            target
        );
        let fallback = host
            .default_input_device()
            .ok_or_else(|| "No input audio device found".to_string())?;
        return Ok((fallback, true));
    }

    let default_dev = host
        .default_input_device()
        .ok_or_else(|| "No input audio device found".to_string())?;
    Ok((default_dev, false))
}

pub(crate) fn open_input_stream(
    device: &cpal::Device,
    tx: mpsc::Sender<Vec<f32>>,
) -> Result<(cpal::Stream, u32, usize, SampleFormat), String> {
    open_input_stream_with_errors(device, tx, None)
}

fn open_input_stream_with_errors(
    device: &cpal::Device,
    tx: mpsc::Sender<Vec<f32>>,
    error_app: Option<AppHandle>,
) -> Result<(cpal::Stream, u32, usize, SampleFormat), String> {
    let supported_config = get_preferred_config(device)?;
    let sample_rate = supported_config.sample_rate().0;
    let channels = supported_config.channels() as usize;
    let sample_format = supported_config.sample_format();
    let config: cpal::StreamConfig = supported_config.into();

    let stream = match sample_format {
        SampleFormat::I8 => build_typed_input_stream::<i8>(device, &config, channels, tx, error_app),
        SampleFormat::I16 => build_typed_input_stream::<i16>(device, &config, channels, tx, error_app),
        SampleFormat::I32 => build_typed_input_stream::<i32>(device, &config, channels, tx, error_app),
        SampleFormat::I64 => build_typed_input_stream::<i64>(device, &config, channels, tx, error_app),
        SampleFormat::U8 => build_typed_input_stream::<u8>(device, &config, channels, tx, error_app),
        SampleFormat::U16 => build_typed_input_stream::<u16>(device, &config, channels, tx, error_app),
        SampleFormat::U32 => build_typed_input_stream::<u32>(device, &config, channels, tx, error_app),
        SampleFormat::U64 => build_typed_input_stream::<u64>(device, &config, channels, tx, error_app),
        SampleFormat::F32 => build_typed_input_stream::<f32>(device, &config, channels, tx, error_app),
        SampleFormat::F64 => build_typed_input_stream::<f64>(device, &config, channels, tx, error_app),
        _ => {
            return Err(format!(
                "Unsupported microphone sample format: {sample_format}"
            ));
        }
    }
    .map_err(|e| format!("Failed to build input stream: {e}"))?;

    stream
        .play()
        .map_err(|e| format!("Failed to start audio stream: {e}"))?;

    Ok((stream, sample_rate, channels, sample_format))
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use super::{
        append_rotating_log, compute_audio_level, dedupe_and_sort_input_devices, downmix_samples,
        is_likely_monitor_source, read_selected_device_from_path, rotated_log_path,
        segment_has_enough_speech, vad_model_candidates, write_selected_device_to_path,
        RecordingMode,
    };

    #[test]
    fn converts_i16_mono_to_f32() {
        let converted = downmix_samples(&[i16::MIN, 0, i16::MAX], 1);
        assert_eq!(converted.len(), 3);
        assert!((converted[0] + 1.0).abs() < 0.0001);
        assert_eq!(converted[1], 0.0);
        assert!((converted[2] - 1.0).abs() < 0.0001);
    }

    #[test]
    fn downmixes_stereo_samples() {
        let converted = downmix_samples(&[1.0_f32, -1.0, 0.5, 0.5], 2);
        assert_eq!(converted, vec![0.0, 0.5]);
    }

    #[test]
    fn automatic_segments_require_a_minimum_speech_ratio() {
        assert!(!segment_has_enough_speech(
            RecordingMode::Automatic,
            10,
            100
        ));
        assert!(segment_has_enough_speech(RecordingMode::Automatic, 15, 100));
    }

    #[test]
    fn push_to_talk_allows_pauses_but_rejects_silent_press() {
        assert!(segment_has_enough_speech(RecordingMode::PushToTalk, 3, 100));
        assert!(!segment_has_enough_speech(
            RecordingMode::PushToTalk,
            2,
            100
        ));
    }

    #[test]
    fn activate_push_to_talk_can_resume_paused_session_for_barge_in() {
        use super::{activate_push_to_talk, AtomicBool, Ordering};

        let paused = AtomicBool::new(true);
        let ptt = AtomicBool::new(false);

        assert!(activate_push_to_talk(&paused, &ptt, false).is_err());
        assert!(paused.load(Ordering::SeqCst));
        assert!(!ptt.load(Ordering::SeqCst));

        assert!(activate_push_to_talk(&paused, &ptt, true).is_ok());
        assert!(!paused.load(Ordering::SeqCst));
        assert!(ptt.load(Ordering::SeqCst));
    }

    #[test]
    fn vad_candidate_paths_include_resource_build_and_dev_ancestors() {
        let primary = PathBuf::from("/app/target/debug/resources/silero_vad.onnx");
        let exe = PathBuf::from("/app/src-tauri/target/debug/tama-desktop");
        let candidates = vad_model_candidates(&primary, Some(&exe));

        assert_eq!(candidates[0], primary);
        assert!(candidates.contains(&PathBuf::from(
            "/app/src-tauri/target/debug/build/resources/silero_vad.onnx"
        )));
        assert!(candidates.contains(&PathBuf::from(
            "/app/src-tauri/resources/silero_vad.onnx"
        )));
    }

    #[test]
    fn rotating_log_writes_and_rotates_when_exceeding_max_bytes() {
        let dir = std::env::temp_dir().join(format!(
            "tama-log-rotate-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let log_file = dir.join("tama-voice.log");
        let backup_file = rotated_log_path(&log_file);

        append_rotating_log(&log_file, 32, "first line of diagnostic data");
        append_rotating_log(&log_file, 32, "second line triggers rotation");
        append_rotating_log(&log_file, 32, "third line after rotation");

        let current = std::fs::read_to_string(&log_file).expect("read active log");
        let rotated = std::fs::read_to_string(&backup_file).expect("read rotated log");
        assert!(current.contains("third line after rotation"));
        assert!(rotated.contains("second line triggers rotation"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dedupe_and_sort_input_devices_prioritizes_default_and_flags_monitors() {
        assert!(is_likely_monitor_source("alsa_output.pci.analog-stereo.monitor"));
        assert!(is_likely_monitor_source("Monitor of Built-in Audio"));
        assert!(is_likely_monitor_source("Stereo Mix (Realtek)"));
        assert!(!is_likely_monitor_source("USB Condenser Microphone"));

        let list = dedupe_and_sort_input_devices(
            vec![
                "alsa_output.hdmi.monitor".to_string(),
                "  ".to_string(),
                "USB Mic".to_string(),
                "Built-in Mic".to_string(),
                "USB Mic".to_string(),
                "Monitor of Speakers".to_string(),
            ],
            Some("Built-in Mic"),
        );

        assert_eq!(list.len(), 4);
        assert_eq!(list[0].name, "Built-in Mic");
        assert!(list[0].is_default);
        assert!(!list[0].is_monitor);

        assert_eq!(list[1].name, "USB Mic");
        assert!(!list[1].is_default);
        assert!(!list[1].is_monitor);

        assert!(list[2].is_monitor);
        assert!(list[3].is_monitor);
    }

    #[test]
    fn compute_audio_level_detects_silence_speech_and_clipping() {
        let (rms, peak, db, clip) = compute_audio_level(&[]);
        assert_eq!(rms, 0.0);
        assert_eq!(peak, 0.0);
        assert_eq!(db, -60.0);
        assert!(!clip);

        let (rms_s, peak_s, db_s, clip_s) = compute_audio_level(&[0.05, -0.05, 0.05, -0.05]);
        assert!((rms_s - 0.05).abs() < 1e-4);
        assert!((peak_s - 0.05).abs() < 1e-4);
        assert!(db_s > -30.0 && db_s < -20.0);
        assert!(!clip_s);

        let (_rms_c, peak_c, _db_c, clip_c) = compute_audio_level(&[0.1, -0.99, 0.2]);
        assert!((peak_c - 0.99).abs() < 1e-4);
        assert!(clip_c);
    }

    #[test]
    fn noise_floor_tracker_handles_empty_short_silence_flat_noise_and_sine_plus_noise() {
        use super::{compute_noise_floor_db_from_frame_rms, NoiseFloorTracker};

        // Empty and shorter than 32 ms (< 512 samples at 16 kHz) must return None (never NaN).
        let mut empty = NoiseFloorTracker::new(16000);
        empty.push_samples(&[]);
        assert_eq!(empty.noise_floor_db(), None);
        empty.push_samples(&vec![0.1; 100]);
        assert_eq!(empty.noise_floor_db(), None);
        assert_eq!(compute_noise_floor_db_from_frame_rms(&[]), None);
        assert_eq!(compute_noise_floor_db_from_frame_rms(&[f32::NAN]), None);

        // Digital silence -> -60.0 dBFS floor.
        let mut silence = NoiseFloorTracker::new(16000);
        silence.push_samples(&vec![0.0; 16000]);
        let sil_db = silence.noise_floor_db().expect("silence db");
        assert!(sil_db.is_finite());
        assert!((sil_db - (-60.0)).abs() <= 1.0, "expected -60 dBFS, got {sil_db}");

        // Flat synthetic noise (deterministic LCG uniform noise scaled to target RMS 0.05 -> -26.02 dBFS).
        let mut state: u64 = 0x1234_5678_9abc_def0;
        let target_rms = 0.05_f32;
        let flat_noise: Vec<f32> = (0..16000 * 2)
            .map(|_| {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                let u = ((state >> 33) as f32) / (u32::MAX as f32 / 2.0) - 1.0; // approx [-1, 1]
                // Uniform [-1, 1] has RMS 1/sqrt(3)
                u * target_rms * 3.0_f32.sqrt()
            })
            .collect();
        let expected_flat_db = 20.0 * target_rms.log10();
        let mut flat_tracker = NoiseFloorTracker::new(16000);
        flat_tracker.push_samples(&flat_noise);
        let flat_db = flat_tracker.noise_floor_db().expect("flat db");
        assert!(flat_db.is_finite());
        assert!(
            (flat_db - expected_flat_db).abs() <= 1.0,
            "expected {expected_flat_db:.2} dBFS ± 1 dB, got {flat_db:.2}"
        );

        // Sine bursts + quiet noise floor: 50% quiet floor (rms ~0.01 = -40 dBFS) + 50% loud 1 kHz sine (amp 0.5).
        // 20th percentile must track the noise floor within ± 1 dB, not the sine bursts.
        let floor_rms = 0.01_f32;
        let expected_floor_db = 20.0 * floor_rms.log10();
        let mut mixed = Vec::with_capacity(16000 * 3);
        let chunk = 512usize; // 32 ms
        for frame_idx in 0..90 {
            let add_sine = frame_idx % 2 == 1;
            for n in 0..chunk {
                state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
                let u = ((state >> 33) as f32) / (u32::MAX as f32 / 2.0) - 1.0;
                let noise = u * floor_rms * 3.0_f32.sqrt();
                let sine = if add_sine {
                    let t = (frame_idx * chunk + n) as f32 / 16000.0;
                    0.5 * (2.0 * std::f32::consts::PI * 1000.0 * t).sin()
                } else {
                    0.0
                };
                mixed.push(noise + sine);
            }
        }
        let mut mixed_tracker = NoiseFloorTracker::new(16000);
        mixed_tracker.push_samples(&mixed);
        let mixed_db = mixed_tracker.noise_floor_db().expect("mixed db");
        assert!(mixed_db.is_finite());
        assert!(
            (mixed_db - expected_floor_db).abs() <= 1.0,
            "expected {expected_floor_db:.2} dBFS ± 1 dB, got {mixed_db:.2}"
        );
    }

    #[test]
    fn selected_device_file_round_trips_and_clears_on_none() {
        let dir = std::env::temp_dir().join(format!(
            "tama-mic-select-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let path = dir.join("audio_input_device.txt");

        assert_eq!(read_selected_device_from_path(&path), None);
        write_selected_device_to_path(&path, Some("  USB Headset  ")).expect("write");
        assert_eq!(
            read_selected_device_from_path(&path),
            Some("USB Headset".to_string())
        );

        write_selected_device_to_path(&path, None).expect("clear");
        assert!(!path.exists());
        assert_eq!(read_selected_device_from_path(&path), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn frame_resampler_try_new_returns_err_on_invalid_params_instead_of_panicking() {
        use super::{FrameResampler, Duration};

        assert!(FrameResampler::try_new(0, 16000, Duration::from_millis(32)).is_err());
        assert!(FrameResampler::try_new(48000, 0, Duration::from_millis(32)).is_err());
        assert!(FrameResampler::try_new(48000, 16000, Duration::from_millis(0)).is_err());

        assert!(FrameResampler::try_new(16000, 16000, Duration::from_millis(32)).is_ok());
        assert!(FrameResampler::try_new(48000, 16000, Duration::from_millis(32)).is_ok());
    }

    #[test]
    fn compute_clipping_ratio_detects_clipped_samples() {
        use super::{compute_clipping_ratio, CLIPPING_RATIO_THRESHOLD};

        assert_eq!(compute_clipping_ratio(&[]), 0.0);
        assert_eq!(compute_clipping_ratio(&[0.1, -0.2, 0.5, -0.97]), 0.0);

        // 3 clipped samples out of 1000 = 0.3% >= 0.2%
        let mut samples = vec![0.2_f32; 1000];
        samples[0] = 0.99;
        samples[1] = -0.98;
        samples[2] = 1.0;
        let ratio = compute_clipping_ratio(&samples);
        assert!((ratio - 0.003).abs() < 1e-6);
        assert!(ratio >= CLIPPING_RATIO_THRESHOLD);
    }
}

// ── Worker: owns the cpal stream + runs VAD pipeline ────────────────────────

#[allow(clippy::too_many_arguments)]
fn run_worker(
    app: AppHandle,
    shutdown: Arc<AtomicBool>,
    worker_exited: Arc<AtomicBool>,
    paused: Arc<AtomicBool>,
    push_to_talk_active: Arc<AtomicBool>,
    recording_mode: RecordingMode,
    selected_device: Option<String>,
    vad_model_path: String,
    segment_sink: SegmentSink,
    ready_tx: mpsc::SyncSender<Result<(), String>>,
) {
    // -- Open microphone (all on this thread so Stream doesn't cross threads) --
    let host = cpal::default_host();
    let (device, fell_back) = match resolve_input_device(&host, selected_device.as_deref()) {
        Ok(res) => res,
        Err(e) => {
            worker_exited.store(true, Ordering::SeqCst);
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let (stream, sample_rate, channels, sample_format) =
        match open_input_stream_with_errors(&device, tx, Some(app.clone())) {
            Ok(res) => res,
            Err(e) => {
                worker_exited.store(true, Ordering::SeqCst);
                let _ = ready_tx.send(Err(e));
                return;
            }
        };

    let dev_info = format!(
        "Audio device: {:?} (fallback={}), rate: {}, channels: {}, format: {:?}",
        device.name().unwrap_or_default(),
        fell_back,
        sample_rate,
        channels,
        sample_format
    );
    log::info!("{}", dev_info);
    diag_log(&app, &dev_info);

    // -- Initialize resampler before signaling ready so invalid sample rates return Err cleanly --
    let mut resampler = match FrameResampler::try_new(
        sample_rate as usize,
        TARGET_SAMPLE_RATE as usize,
        Duration::from_millis(VAD_FRAME_MS as u64),
    ) {
        Ok(r) => r,
        Err(e) => {
            diag_log(&app, &format!("Resampler init failed: {e}"));
            worker_exited.store(true, Ordering::SeqCst);
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    // -- Initialize VAD --
    diag_log(&app, &format!("Loading VAD model from: {}", vad_model_path));
    let mut vad = match vad_rs::Vad::new(&vad_model_path, TARGET_SAMPLE_RATE as usize) {
        Ok(v) => {
            diag_log(&app, "VAD initialized successfully");
            v
        }
        Err(e) => {
            diag_log(&app, &format!("VAD init failed: {e}"));
            worker_exited.store(true, Ordering::SeqCst);
            let _ = ready_tx.send(Err(format!("VAD init failed: {e}")));
            return;
        }
    };

    // Signal success to the calling command
    let _ = ready_tx.send(Ok(()));
    diag_log(&app, "Worker ready, entering processing loop");

    // -- Processing loop --
    let mut speech_buf: Vec<f32> = Vec::new();
    let mut is_speech = false;
    let mut speech_start: Option<Instant> = None;
    let mut last_speech_time: Option<Instant> = None;
    let mut last_amplitude_emit = Instant::now();
    let session_start = Instant::now();
    let mut stream_disconnected = false;
    let mut last_diag_log = Instant::now();

    // Onset confirmation: count consecutive speech frames before committing
    let mut consecutive_speech: u32 = 0;

    // Track how many VAD frames were classified as speech within the current segment
    let mut speech_frame_count: u32 = 0;
    let mut total_frame_count: u32 = 0;

    let pad_frames = (SPEECH_PAD_MS as usize * TARGET_SAMPLE_RATE as usize) / 1000;
    let mut pre_speech_ring: Vec<f32> = Vec::with_capacity(pad_frames);

    while !shutdown.load(Ordering::Relaxed) {
        let raw = match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(s) => s,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                stream_disconnected = true;
                break;
            }
        };

        // While paused (AI is speaking via TTS), discard all audio and reset VAD
        // state so the AI's voice is never captured or transcribed.
        if paused.load(Ordering::Relaxed) {
            push_to_talk_active.store(false, Ordering::Relaxed);
            if is_speech {
                is_speech = false;
                speech_buf.clear();
                pre_speech_ring.clear();
                consecutive_speech = 0;
                speech_frame_count = 0;
                total_frame_count = 0;
                vad.reset();
            }
            continue;
        }

        let rms = (raw.iter().map(|s| s * s).sum::<f32>() / raw.len().max(1) as f32).sqrt();

        // Log audio levels periodically for diagnostics (every 2s for first 10s, then every 10s)
        let diag_interval = if session_start.elapsed().as_secs() < 10 {
            2000
        } else {
            10000
        };
        if last_diag_log.elapsed().as_millis() as u64 >= diag_interval {
            let peak = raw.iter().map(|s| s.abs()).fold(0.0f32, f32::max);
            let msg = format!(
                "Audio diag: rms={:.6}, peak={:.6}, samples={}, is_speech={}",
                rms,
                peak,
                raw.len(),
                is_speech
            );
            log::info!("{}", msg);
            diag_log(&app, &msg);
            last_diag_log = Instant::now();
        }

        if last_amplitude_emit.elapsed() >= Duration::from_millis(AMPLITUDE_INTERVAL_MS) {
            let should_emit_level = recording_mode == RecordingMode::Automatic
                || push_to_talk_active.load(Ordering::Relaxed);
            let _ = app.emit(
                "voice-amplitude",
                AmplitudePayload {
                    level: if should_emit_level { rms } else { 0.0 },
                },
            );
            last_amplitude_emit = Instant::now();
        }

        if recording_mode == RecordingMode::PushToTalk {
            if push_to_talk_active.load(Ordering::Relaxed) {
                if !is_speech {
                    diag_log(&app, "Push-to-talk recording started");
                    is_speech = true;
                    speech_start = Some(Instant::now());
                    last_speech_time = None;
                    speech_frame_count = 0;
                    total_frame_count = 0;
                    speech_buf.clear();
                    pre_speech_ring.clear();
                    vad.reset();
                    let _ = app.emit("voice-speech-start", EmptyPayload {});
                }

                let mut hit_max_ptt_limit = false;
                resampler.push(&raw, |frame: &[f32]| {
                    if hit_max_ptt_limit {
                        return;
                    }
                    let remaining = MAX_SPEECH_SAMPLES.saturating_sub(speech_buf.len());
                    if remaining == 0 {
                        hit_max_ptt_limit = true;
                        return;
                    }
                    let slice = &frame[..frame.len().min(remaining)];
                    speech_buf.extend_from_slice(slice);
                    total_frame_count += 1;

                    let frame_rms = (frame.iter().map(|sample| sample * sample).sum::<f32>()
                        / frame.len() as f32)
                        .sqrt();
                    if frame_rms >= ENERGY_GATE {
                        match vad.compute(frame) {
                            Ok(result) if result.prob > SPEECH_THRESHOLD => {
                                speech_frame_count += 1;
                            }
                            Ok(_) => {}
                            Err(err) => diag_log(&app, &format!("VAD compute error: {err:?}")),
                        }
                    }

                    if speech_buf.len() >= MAX_SPEECH_SAMPLES
                        || speech_start
                            .map(|t| t.elapsed().as_millis() as u64 >= MAX_SPEECH_S * 1000)
                            .unwrap_or(false)
                    {
                        hit_max_ptt_limit = true;
                    }
                });

                if hit_max_ptt_limit {
                    diag_log(&app, "Push-to-talk reached MAX_SPEECH_S cap; finalizing segment");
                    push_to_talk_active.store(false, Ordering::SeqCst);
                    finalize_speech(
                        &app,
                        &mut is_speech,
                        &mut speech_buf,
                        &mut speech_start,
                        &mut vad,
                        &mut pre_speech_ring,
                        speech_frame_count,
                        total_frame_count,
                        recording_mode,
                        &segment_sink,
                    );
                    speech_frame_count = 0;
                    total_frame_count = 0;
                }
            } else if is_speech {
                resampler.flush(|frame: &[f32]| {
                    speech_buf.extend_from_slice(frame);
                });
                finalize_speech(
                    &app,
                    &mut is_speech,
                    &mut speech_buf,
                    &mut speech_start,
                    &mut vad,
                    &mut pre_speech_ring,
                    speech_frame_count,
                    total_frame_count,
                    recording_mode,
                    &segment_sink,
                );
                speech_frame_count = 0;
                total_frame_count = 0;
            }

            continue;
        }

        resampler.push(&raw, |frame: &[f32]| {
            if !is_speech {
                // Keep a rolling pre-roll buffer even while onset is being confirmed so
                // the first speech frames are preserved when a segment starts.
                extend_pre_speech_ring(&mut pre_speech_ring, frame, pad_frames);
            }

            // Energy gate: skip frames that are practically silent
            let rms = (frame.iter().map(|s| s * s).sum::<f32>() / frame.len() as f32).sqrt();
            if rms < ENERGY_GATE {
                // Dead silence -- treat as definite silence
                consecutive_speech = 0;
                if is_speech {
                    // Still accumulate for the trailing buffer
                    speech_buf.extend_from_slice(frame);
                    total_frame_count += 1;

                    let silence_dur = last_speech_time
                        .map(|t| t.elapsed().as_millis() as u64)
                        .unwrap_or(0);
                    if silence_dur > MAX_SILENCE_MS {
                        finalize_speech(
                            &app,
                            &mut is_speech,
                            &mut speech_buf,
                            &mut speech_start,
                            &mut vad,
                            &mut pre_speech_ring,
                            speech_frame_count,
                            total_frame_count,
                            recording_mode,
                            &segment_sink,
                        );
                        speech_frame_count = 0;
                        total_frame_count = 0;
                    }
                }
                return;
            }

            let result = match vad.compute(frame) {
                Ok(r) => r,
                Err(e) => {
                    diag_log(&app, &format!("VAD compute error: {e:?}"));
                    return;
                }
            };

            let prob = result.prob;
            let frame_is_speech = prob > SPEECH_THRESHOLD;
            let frame_is_silence = prob < SILENCE_THRESHOLD;

            if frame_is_speech {
                consecutive_speech += 1;

                if !is_speech && consecutive_speech >= ONSET_FRAMES {
                    diag_log(&app, "Speech onset");
                    is_speech = true;
                    speech_start = Some(Instant::now());
                    last_speech_time = Some(Instant::now());
                    speech_frame_count = 0;
                    total_frame_count = 0;
                    let _ = app.emit("voice-speech-start", EmptyPayload {});
                    speech_buf.clear();
                    speech_buf.extend_from_slice(&pre_speech_ring);
                }

                if is_speech {
                    last_speech_time = Some(Instant::now());
                    speech_buf.extend_from_slice(frame);
                    speech_frame_count += 1;
                    total_frame_count += 1;
                }
            } else {
                consecutive_speech = 0;

                if is_speech {
                    speech_buf.extend_from_slice(frame);
                    total_frame_count += 1;

                    let no_speech_dur = last_speech_time
                        .map(|t| t.elapsed().as_millis() as u64)
                        .unwrap_or(0);
                    let speech_dur = speech_start
                        .map(|t| t.elapsed().as_millis() as u64)
                        .unwrap_or(0);

                    // End on clear silence (fast path)
                    // OR on prolonged absence of speech frames even with ambient noise
                    // OR on max speech duration
                    let should_end = (frame_is_silence && no_speech_dur > MAX_SILENCE_MS)
                        || no_speech_dur > MAX_NO_SPEECH_MS
                        || speech_dur > MAX_SPEECH_S * 1000;

                    if should_end {
                        finalize_speech(
                            &app,
                            &mut is_speech,
                            &mut speech_buf,
                            &mut speech_start,
                            &mut vad,
                            &mut pre_speech_ring,
                            speech_frame_count,
                            total_frame_count,
                            recording_mode,
                            &segment_sink,
                        );
                        speech_frame_count = 0;
                        total_frame_count = 0;
                    }
                } else {
                    // Pre-roll is already tracked at the top of the frame handler.
                }
            }
        });
    }

    // Flush remaining speech if the audio stream ended unexpectedly (not on intentional stop)
    if !shutdown.load(Ordering::Relaxed) && is_speech && !speech_buf.is_empty() {
        resampler.flush(|frame: &[f32]| {
            speech_buf.extend_from_slice(frame);
        });
        finalize_speech(
            &app,
            &mut is_speech,
            &mut speech_buf,
            &mut speech_start,
            &mut vad,
            &mut pre_speech_ring,
            speech_frame_count,
            total_frame_count,
            recording_mode,
            &segment_sink,
        );
    }

    // Stream is dropped here, ending capture
    drop(stream);
    drop(segment_sink);
    worker_exited.store(true, Ordering::SeqCst);

    // If the audio stream disconnected unexpectedly (e.g. mic unplugged or BT profile switch),
    // clean up the active session handle without self-joining and notify the frontend so the
    // user can immediately re-enable the mic without hitting "Voice session already running".
    if stream_disconnected && !shutdown.load(Ordering::Relaxed) {
        log::error!("Audio input stream disconnected unexpectedly; cleaning up voice session");
        diag_log(&app, "Audio input stream disconnected unexpectedly");
        let voice_state = app.state::<VoiceSessionState>();
        voice_state.paused.store(false, Ordering::SeqCst);
        voice_state
            .push_to_talk_active
            .store(false, Ordering::SeqCst);
        if let Ok(mut lock) = voice_state.handle.lock() {
            if let Some(ref handle) = *lock {
                if Arc::ptr_eq(&handle.shutdown, &shutdown) {
                    if let Some(mut own_handle) = lock.take() {
                        own_handle.shutdown.store(true, Ordering::SeqCst);
                        // Detach our own JoinHandle before Drop so we never join() ourselves.
                        let _ = own_handle.worker.take();
                    }
                }
            }
        }
        let _ = app.emit(
            "voice-error",
            ErrorPayload {
                message: "Microphone stream disconnected. Check your audio device and try again."
                    .to_string(),
            },
        );
    }

    log::info!("Voice session worker stopped");
}

/// End the current speech segment: check speech ratio, emit events, and
/// either transcribe PCM directly in Rust (local Whisper) or forward Base64 PCM
/// to the webview (OpenAI Whisper API).
#[allow(clippy::too_many_arguments)]
fn finalize_speech(
    app: &AppHandle,
    is_speech: &mut bool,
    speech_buf: &mut Vec<f32>,
    speech_start: &mut Option<Instant>,
    vad: &mut vad_rs::Vad,
    pre_speech_ring: &mut Vec<f32>,
    speech_frame_count: u32,
    total_frame_count: u32,
    recording_mode: RecordingMode,
    segment_sink: &SegmentSink,
) {
    *is_speech = false;

    let speech_dur = speech_start
        .map(|t| t.elapsed().as_millis() as u64)
        .unwrap_or(0);

    let speech_ratio = if total_frame_count > 0 {
        speech_frame_count as f32 / total_frame_count as f32
    } else {
        0.0
    };

    let seg_msg = format!(
        "Speech segment: {:.0}ms, {}/{} frames speech ({:.0}%)",
        speech_dur,
        speech_frame_count,
        total_frame_count,
        speech_ratio * 100.0,
    );
    log::info!("{}", seg_msg);
    diag_log(app, &seg_msg);

    let has_enough_speech =
        segment_has_enough_speech(recording_mode, speech_frame_count, total_frame_count);

    if speech_dur >= MIN_SPEECH_MS && !speech_buf.is_empty() && has_enough_speech {
        let _ = app.emit("voice-speech-end", EmptyPayload {});
        let audio = std::mem::take(speech_buf);
        let clipping_ratio = compute_clipping_ratio(&audio);
        let _ = app.emit(
            "voice-audio-quality",
            AudioQualityPayload {
                clipping_ratio,
                is_clipping: clipping_ratio >= CLIPPING_RATIO_THRESHOLD,
            },
        );
        match segment_sink {
            SegmentSink::LocalWhisper(tx) => {
                let tx_msg = format!(
                    "Queueing {} PCM samples ({:.1}s) directly for local Whisper (zero Base64)",
                    audio.len(),
                    audio.len() as f64 / TARGET_SAMPLE_RATE as f64
                );
                log::info!("{}", tx_msg);
                diag_log(app, &tx_msg);
                let _ = app.emit("voice-transcription-start", EmptyPayload {});
                if tx.send(audio).is_err() {
                    let _ = app.emit(
                        "voice-transcription-error",
                        ErrorPayload {
                            message: "Local transcription worker closed".to_string(),
                        },
                    );
                }
            }
            SegmentSink::WebViewBase64 => {
                let app2 = app.clone();
                std::thread::spawn(move || {
                    emit_audio_segment(app2, audio);
                });
            }
        }
    } else {
        let _ = app.emit("voice-speech-cancelled", EmptyPayload {});
        if !has_enough_speech && total_frame_count > 0 {
            log::info!(
                "Discarding segment: insufficient speech ({:.0}% speech frames)",
                speech_ratio * 100.0,
            );
        }
        speech_buf.clear();
    }

    vad.reset();
    pre_speech_ring.clear();
    *speech_start = None;
}

fn segment_has_enough_speech(
    recording_mode: RecordingMode,
    speech_frame_count: u32,
    total_frame_count: u32,
) -> bool {
    match recording_mode {
        RecordingMode::Automatic => {
            total_frame_count > 0
                && speech_frame_count as f32 / total_frame_count as f32 >= MIN_SPEECH_RATIO
        }
        RecordingMode::PushToTalk => speech_frame_count >= ONSET_FRAMES,
    }
}

fn emit_audio_segment(app: AppHandle, audio: Vec<f32>) {
    use base64::Engine;

    let tx_msg = format!(
        "Emitting audio segment with {} samples ({:.1}s)",
        audio.len(),
        audio.len() as f64 / TARGET_SAMPLE_RATE as f64
    );
    log::info!("{}", tx_msg);
    diag_log(&app, &tx_msg);

    let mut raw_bytes = Vec::with_capacity(audio.len() * std::mem::size_of::<f32>());
    for sample in audio {
        raw_bytes.extend_from_slice(&sample.to_le_bytes());
    }

    let audio_base64 = base64::engine::general_purpose::STANDARD.encode(raw_bytes);
    let _ = app.emit(
        "voice-audio-segment",
        AudioSegmentPayload {
            audio_base64,
            sample_rate: TARGET_SAMPLE_RATE,
        },
    );
}

// ── Tauri commands ──────────────────────────────────────────────────────────

fn vad_model_candidates(primary: &Path, current_exe: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = vec![primary.to_path_buf()];

    if let Some(exe_dir) = current_exe.and_then(Path::parent) {
        // Cargo 1.100+ nests build-script OUT_DIR one level deeper, so tauri-build
        // places dev resources under `<profile>/build/resources/` instead of `<profile>/resources/`.
        candidates.push(exe_dir.join("build").join("resources").join("silero_vad.onnx"));

        // Walk up to 4 ancestors from exe_dir (covers `src-tauri/target/<profile>/`
        // and `src-tauri/target/<triple>/<profile>/`) without hardcoding dev paths.
        for ancestor in exe_dir.ancestors().skip(1).take(4) {
            candidates.push(ancestor.join("resources").join("silero_vad.onnx"));
        }
    }

    candidates
}

fn resolve_vad_model_path(app: &AppHandle) -> Result<PathBuf, String> {
    let primary = app
        .path()
        .resolve(
            "resources/silero_vad.onnx",
            tauri::path::BaseDirectory::Resource,
        )
        .map_err(|e| format!("Failed to resolve VAD model path: {e}"))?;

    let current_exe = std::env::current_exe().ok();
    let candidates = vad_model_candidates(&primary, current_exe.as_deref());

    if let Some(found) = candidates.into_iter().find(|path| path.exists()) {
        return Ok(found);
    }

    Err(format!(
        "Silero VAD model not found at {}",
        primary.display()
    ))
}

#[tauri::command]
pub async fn start_voice_session(
    app: AppHandle,
    voice_state: State<'_, VoiceSessionState>,
    require_whisper_loaded: Option<bool>,
    transcribe_locally: Option<bool>,
    recording_mode: Option<RecordingMode>,
    language: Option<String>,
    initial_prompt: Option<String>,
    allow_prompt_match: Option<bool>,
    whisper_state: State<'_, WhisperModelState>,
) -> Result<(), String> {
    {
        let mut lock = voice_state.handle.lock().map_err(|e| e.to_string())?;
        if let Some(ref handle) = *lock {
            if handle.worker_exited.load(Ordering::SeqCst) {
                // Reap any already-exited worker so the user can restart cleanly.
                let _ = lock.take();
            } else {
                return Err("Voice session already running".into());
            }
        }
    }

    let transcribe_locally = transcribe_locally.unwrap_or_else(|| require_whisper_loaded.unwrap_or(true));
    let require_whisper_loaded = require_whisper_loaded.unwrap_or(transcribe_locally);
    let recording_mode = recording_mode.unwrap_or_default();
    let allow_prompt_match = allow_prompt_match.unwrap_or(false);
    if require_whisper_loaded && !whisper_state.is_loaded() {
        return Err("Whisper model not loaded. Load it first from Settings.".into());
    }

    let vad_model_path = resolve_vad_model_path(&app)?;

    let vad_path_str = vad_model_path
        .to_str()
        .ok_or("Invalid VAD model path")?
        .to_string();

    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_exited = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

    // Reset paused / prompt state on session start
    voice_state.paused.store(false, Ordering::SeqCst);
    voice_state
        .push_to_talk_active
        .store(false, Ordering::SeqCst);
    {
        let mut prompt_guard = voice_state.initial_prompt.lock().map_err(|e| e.to_string())?;
        *prompt_guard = initial_prompt;
    }

    let segment_sink = if transcribe_locally {
        let (seg_tx, mut seg_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<f32>>();
        let task_app = app.clone();
        let task_shutdown = shutdown.clone();
        let task_prompt = voice_state.initial_prompt.clone();
        let task_lang = language.unwrap_or_else(|| "ja".to_string());

        tauri::async_runtime::spawn(async move {
            while let Some(audio) = seg_rx.recv().await {
                if task_shutdown.load(Ordering::Relaxed) {
                    break;
                }
                let prompt = task_prompt
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone();
                let whisper_state = task_app.state::<WhisperModelState>();
                let debug_enabled = task_app
                    .state::<crate::voice_debug::VoiceDebugState>()
                    .mode()
                    .is_enabled();
                let debug_audio = debug_enabled.then(|| audio.clone());
                let debug_model_id = if debug_enabled {
                    whisper_state.loaded_model_id()
                } else {
                    None
                };
                match crate::whisper::transcribe_pcm_with_confidence(
                    &whisper_state,
                    audio,
                    Some(task_lang.clone()),
                    prompt,
                    allow_prompt_match,
                )
                .await
                {
                    Ok(res) => {
                        if let Some(samples) = debug_audio {
                            crate::voice_debug::record_voice_turn_if_enabled(
                                &task_app,
                                &samples,
                                debug_model_id,
                                res.text.clone(),
                            );
                        }
                        if !task_shutdown.load(Ordering::Relaxed) {
                            let _ = task_app.emit(
                                "voice-transcription",
                                TranscriptionPayload {
                                    text: res.text,
                                    confidence: res.confidence,
                                },
                            );
                        }
                    }
                    Err(message) => {
                        if !task_shutdown.load(Ordering::Relaxed) {
                            let _ = task_app
                                .emit("voice-transcription-error", ErrorPayload { message });
                        }
                    }
                }
            }
        });

        SegmentSink::LocalWhisper(seg_tx)
    } else {
        SegmentSink::WebViewBase64
    };

    // Stop any live Settings mic monitor before opening the voice session stream.
    voice_state.stop_monitor_sync();

    let selected_device = sync_selected_device_from_disk(&app, &voice_state);

    let worker_shutdown = shutdown.clone();
    let worker_exited_flag = worker_exited.clone();
    let worker_paused = voice_state.paused.clone();
    let worker_push_to_talk_active = voice_state.push_to_talk_active.clone();
    let worker_app = app.clone();
    let worker = std::thread::spawn(move || {
        run_worker(
            worker_app,
            worker_shutdown,
            worker_exited_flag,
            worker_paused,
            worker_push_to_talk_active,
            recording_mode,
            selected_device,
            vad_path_str,
            segment_sink,
            ready_tx,
        );
    });

    // Wait for the worker to signal success or failure
    let result = ready_rx
        .recv_timeout(Duration::from_secs(10))
        .map_err(|_| "Timeout waiting for audio device initialization".to_string())?;

    if let Err(err) = result {
        shutdown.store(true, Ordering::SeqCst);
        let _ = worker.join();
        return Err(err);
    }

    let mut lock = voice_state.handle.lock().map_err(|e| e.to_string())?;
    *lock = Some(SessionHandle {
        shutdown,
        worker_exited,
        worker: Some(worker),
    });

    log::info!(
        "Voice session started (transcribe_locally={})",
        transcribe_locally
    );
    Ok(())
}

#[tauri::command]
pub fn set_voice_initial_prompt(
    voice_state: State<'_, VoiceSessionState>,
    initial_prompt: Option<String>,
) -> Result<(), String> {
    let mut guard = voice_state.initial_prompt.lock().map_err(|e| e.to_string())?;
    *guard = initial_prompt;
    Ok(())
}

#[tauri::command]
pub async fn stop_voice_session(voice_state: State<'_, VoiceSessionState>) -> Result<(), String> {
    voice_state.paused.store(false, Ordering::SeqCst);
    voice_state
        .push_to_talk_active
        .store(false, Ordering::SeqCst);
    let mut lock = voice_state.handle.lock().map_err(|e| e.to_string())?;
    if let Some(mut handle) = lock.take() {
        handle.shutdown.store(true, Ordering::SeqCst);
        if let Some(w) = handle.worker.take() {
            let _ = w.join();
        }
        log::info!("Voice session stopped");
    }
    Ok(())
}

#[tauri::command]
pub async fn pause_voice_session(voice_state: State<'_, VoiceSessionState>) -> Result<(), String> {
    voice_state.paused.store(true, Ordering::SeqCst);
    voice_state
        .push_to_talk_active
        .store(false, Ordering::SeqCst);
    log::info!("Voice session paused");
    Ok(())
}

#[tauri::command]
pub async fn resume_voice_session(voice_state: State<'_, VoiceSessionState>) -> Result<(), String> {
    voice_state.paused.store(false, Ordering::SeqCst);
    log::info!("Voice session resumed");
    Ok(())
}

fn activate_push_to_talk(
    paused: &AtomicBool,
    push_to_talk_active: &AtomicBool,
    resume_if_paused: bool,
) -> Result<(), String> {
    if paused.load(Ordering::SeqCst) {
        if resume_if_paused {
            paused.store(false, Ordering::SeqCst);
            log::info!("Voice session resumed via push-to-talk interrupt");
        } else {
            return Err("Voice session is paused".into());
        }
    }

    push_to_talk_active.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub async fn begin_push_to_talk(
    voice_state: State<'_, VoiceSessionState>,
    resume_if_paused: Option<bool>,
) -> Result<(), String> {
    let is_running = voice_state
        .handle
        .lock()
        .map_err(|error| error.to_string())?
        .is_some();
    if !is_running {
        return Err("Voice session is not running".into());
    }

    activate_push_to_talk(
        &voice_state.paused,
        &voice_state.push_to_talk_active,
        resume_if_paused.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn end_push_to_talk(voice_state: State<'_, VoiceSessionState>) -> Result<(), String> {
    voice_state
        .push_to_talk_active
        .store(false, Ordering::SeqCst);
    Ok(())
}

// ── Microphone selection & live level monitor (Settings) ────────────────────

#[tauri::command]
pub async fn list_audio_input_devices() -> Result<Vec<AudioInputDeviceInfo>, String> {
    tokio::task::spawn_blocking(|| {
        let host = cpal::default_host();
        let default_name = host
            .default_input_device()
            .and_then(|d| d.name().ok());
        let raw_names: Vec<String> = match host.input_devices() {
            Ok(iter) => iter.filter_map(|d| d.name().ok()).collect(),
            Err(err) => {
                log::warn!("Failed to enumerate audio input devices: {err}");
                default_name.clone().into_iter().collect()
            }
        };
        dedupe_and_sort_input_devices(raw_names, default_name.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to list audio input devices: {e}"))
}

#[tauri::command]
pub fn get_selected_audio_input_device(
    app: AppHandle,
    voice_state: State<'_, VoiceSessionState>,
) -> Result<Option<String>, String> {
    Ok(sync_selected_device_from_disk(&app, &voice_state))
}

#[tauri::command]
pub fn set_selected_audio_input_device(
    app: AppHandle,
    voice_state: State<'_, VoiceSessionState>,
    device_name: Option<String>,
) -> Result<Option<String>, String> {
    let normalized = normalize_device_name(device_name.as_deref());
    let path = selected_input_device_file(&app)?;
    write_selected_device_to_path(&path, normalized.as_deref())?;
    if let Ok(mut guard) = voice_state.selected_device.lock() {
        *guard = normalized.clone();
    }
    log::info!(
        "Selected audio input device updated: {}",
        normalized.as_deref().unwrap_or("system default")
    );
    Ok(normalized)
}

fn run_mic_monitor_worker(
    app: AppHandle,
    shutdown: Arc<AtomicBool>,
    preferred_device: Option<String>,
    ready_tx: mpsc::SyncSender<Result<String, String>>,
) {
    let host = cpal::default_host();
    let (device, fell_back) = match resolve_input_device(&host, preferred_device.as_deref()) {
        Ok(res) => res,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    let device_name = device.name().unwrap_or_else(|_| "Default Microphone".to_string());
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let (stream, sample_rate, _channels, _fmt) = match open_input_stream(&device, tx) {
        Ok(res) => res,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return;
        }
    };

    let _ = ready_tx.send(Ok(device_name.clone()));

    let mut window_buf: Vec<f32> = Vec::with_capacity(4096);
    let mut noise_floor = NoiseFloorTracker::new(sample_rate);
    let mut last_emit = Instant::now();

    while !shutdown.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(samples) => {
                window_buf.extend_from_slice(&samples);
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }

        if last_emit.elapsed() >= Duration::from_millis(MIC_MONITOR_INTERVAL_MS) {
            let (rms, peak, db, clipping) = compute_audio_level(&window_buf);
            noise_floor.push_samples(&window_buf);
            window_buf.clear();
            let _ = app.emit(
                "mic-monitor-level",
                MicLevelPayload {
                    rms,
                    peak,
                    db,
                    clipping,
                    device_name: device_name.clone(),
                    fell_back_to_default: fell_back,
                    noise_floor_db: noise_floor.noise_floor_db(),
                },
            );
            last_emit = Instant::now();
        }
    }

    drop(stream);
}

#[tauri::command]
pub async fn start_mic_monitor(
    app: AppHandle,
    voice_state: State<'_, VoiceSessionState>,
    device_name: Option<String>,
) -> Result<String, String> {
    {
        let lock = voice_state.handle.lock().map_err(|e| e.to_string())?;
        if lock.is_some() {
            return Err("Cannot test microphone while a voice session is active".into());
        }
    }

    // Replace any already-running monitor cleanly.
    voice_state.stop_monitor_sync();

    let preferred = match device_name {
        Some(name) => normalize_device_name(Some(&name)),
        None => sync_selected_device_from_disk(&app, &voice_state),
    };

    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker_app = app.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<String, String>>(1);

    let worker = std::thread::spawn(move || {
        run_mic_monitor_worker(worker_app, worker_shutdown, preferred, ready_tx);
    });

    let active_device_name = match ready_rx
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Timeout starting microphone monitor".to_string())?
    {
        Ok(name) => name,
        Err(err) => {
            shutdown.store(true, Ordering::SeqCst);
            let _ = worker.join();
            return Err(err);
        }
    };

    let mut lock = voice_state.monitor.lock().map_err(|e| e.to_string())?;
    *lock = Some(SessionHandle {
        shutdown,
        worker_exited: Arc::new(AtomicBool::new(false)),
        worker: Some(worker),
    });
    log::info!("Mic monitor started on '{}'", active_device_name);
    Ok(active_device_name)
}

#[tauri::command]
pub async fn stop_mic_monitor(voice_state: State<'_, VoiceSessionState>) -> Result<(), String> {
    voice_state.stop_monitor_sync();
    Ok(())
}

// ── Audio helpers ───────────────────────────────────────────────────────────

fn get_preferred_config(device: &cpal::Device) -> Result<cpal::SupportedStreamConfig, String> {
    let supported_configs = device
        .supported_input_configs()
        .map_err(|e| format!("Failed to get supported configs: {e}"))?;

    let mut best_config: Option<cpal::SupportedStreamConfigRange> = None;

    for config_range in supported_configs {
        if config_range.min_sample_rate().0 <= TARGET_SAMPLE_RATE
            && config_range.max_sample_rate().0 >= TARGET_SAMPLE_RATE
        {
            match best_config {
                None => best_config = Some(config_range),
                Some(ref current) => {
                    let score = |fmt: SampleFormat| match fmt {
                        SampleFormat::F32 => 4,
                        SampleFormat::I16 => 3,
                        SampleFormat::I32 => 2,
                        _ => 1,
                    };
                    if score(config_range.sample_format()) > score(current.sample_format()) {
                        best_config = Some(config_range);
                    }
                }
            }
        }
    }

    if let Some(config) = best_config {
        return Ok(config.with_sample_rate(SampleRate(TARGET_SAMPLE_RATE)));
    }

    device
        .default_input_config()
        .map_err(|e| format!("Failed to get default input config: {e}"))
}
