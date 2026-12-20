use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use cpal::traits::DeviceTrait;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::voice_session::{
    compute_audio_level, open_input_stream, resolve_input_device, sync_selected_device_from_disk,
    FrameResampler, MicLevelPayload, VoiceSessionState, TARGET_SAMPLE_RATE,
};
use crate::whisper::WhisperModelState;

const DEBUG_DIR_NAME: &str = "debug-voice-turns";
const MANIFEST_FILENAME: &str = "manifest.json";
const MAX_RING_SAMPLES: usize = 5;
const MAX_RECORDED_SAMPLES: usize = 30;
const MAX_SAMPLE_RECORDING_SECS: u64 = 30;
const MONITOR_EMIT_INTERVAL_MS: u64 = 50;

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum VoiceDebugMode {
    #[default]
    Off,
    Ring5,
    Sample30,
}

impl VoiceDebugMode {
    pub fn max_samples(self) -> usize {
        match self {
            Self::Off => 0,
            Self::Ring5 => MAX_RING_SAMPLES,
            Self::Sample30 => MAX_RECORDED_SAMPLES,
        }
    }

    pub fn is_enabled(self) -> bool {
        !matches!(self, Self::Off)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDebugSample {
    pub id: String,
    pub created_at_ms: u64,
    pub duration_ms: u64,
    pub rms: f32,
    pub peak: f32,
    pub db: f32,
    pub clipping: bool,
    pub source: String,
    pub model_id: Option<String>,
    pub transcript: String,
    pub expected_text: String,
    pub wav_filename: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceDebugStatus {
    pub mode: VoiceDebugMode,
    pub max_samples: usize,
    pub sample_count: usize,
    pub is_recording_sample: bool,
    pub temp_dir_path: Option<String>,
    pub samples: Vec<VoiceDebugSample>,
}

#[derive(Default)]
struct DebugInner {
    mode: VoiceDebugMode,
    samples: VecDeque<VoiceDebugSample>,
    next_seq: u64,
}

struct SampleRecorderHandle {
    shutdown: Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<Vec<f32>>>,
}

pub struct VoiceDebugState {
    inner: Mutex<DebugInner>,
    recorder: Mutex<Option<SampleRecorderHandle>>,
}

impl VoiceDebugState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(DebugInner::default()),
            recorder: Mutex::new(None),
        }
    }

    pub fn mode(&self) -> VoiceDebugMode {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .mode
    }

    fn stop_recorder_discard(&self) {
        if let Ok(mut lock) = self.recorder.lock() {
            if let Some(mut handle) = lock.take() {
                handle.shutdown.store(true, Ordering::SeqCst);
                if let Some(w) = handle.worker.take() {
                    let _ = w.join();
                }
            }
        }
    }

    /// Stop any active sample recorder and remove all temporary debug audio files.
    /// Called on app exit so temporary voice recordings never persist after closing Tama.
    pub fn shutdown_and_wipe(&self, app: &AppHandle) {
        self.stop_recorder_discard();
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.mode = VoiceDebugMode::Off;
            inner.samples.clear();
        }
        if let Ok(dir) = debug_capture_dir(app) {
            wipe_dir(&dir);
        }
        log::info!("Voice debug capture stopped and temporary directory wiped");
    }
}

pub fn debug_capture_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_cache_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("Failed to resolve cache dir for voice debug capture: {e}"))?;
    Ok(base.join(DEBUG_DIR_NAME))
}

/// Remove any leftover temporary voice recordings from a previous crashed session.
pub fn cleanup_on_startup(app: &AppHandle) {
    if let Ok(dir) = debug_capture_dir(app) {
        if dir.exists() {
            wipe_dir(&dir);
            log::info!("Cleaned up stale voice debug capture directory on startup");
        }
    }
}

pub fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("Failed to create temporary voice debug directory: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to set 0700 permissions on voice debug directory: {e}"))?;
    }

    Ok(())
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|e| format!("Failed to write temporary debug file: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn wipe_dir(dir: &Path) {
    if dir.exists() {
        if let Err(err) = std::fs::remove_dir_all(dir) {
            log::warn!("Failed to wipe temporary voice debug directory: {err}");
        }
    }
}

/// Encode 16 kHz mono f32 PCM samples (`[-1.0, 1.0]`) into a standard 16-bit PCM WAV byte buffer.
pub fn encode_pcm_f32_to_wav_i16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let num_channels: u16 = 1;
    let bits_per_sample: u16 = 16;
    let byte_rate: u32 = sample_rate * num_channels as u32 * (bits_per_sample as u32 / 8);
    let block_align: u16 = num_channels * (bits_per_sample / 8);
    let data_bytes: u32 = (samples.len() * 2).min(u32::MAX as usize) as u32;
    let riff_size: u32 = 36u32.saturating_add(data_bytes);

    let mut out = Vec::with_capacity(44 + data_bytes as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WAVE");
    out.extend_from_slice(b"fmt ");
    out.extend_from_slice(&16u32.to_le_bytes()); // PCM chunk size
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM audio format
    out.extend_from_slice(&num_channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&block_align.to_le_bytes());
    out.extend_from_slice(&bits_per_sample.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_bytes.to_le_bytes());

    for &sample in samples {
        let clamped = if sample.is_finite() {
            sample.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        let pcm_i16 = (clamped * i16::MAX as f32).round() as i16;
        out.extend_from_slice(&pcm_i16.to_le_bytes());
    }

    out
}

fn current_timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn save_manifest_locked(dir: &Path, samples: &VecDeque<VoiceDebugSample>) -> Result<(), String> {
    if !dir.exists() {
        ensure_private_dir(dir)?;
    }
    let ordered: Vec<&VoiceDebugSample> = samples.iter().collect();
    let json = serde_json::to_vec_pretty(&ordered)
        .map_err(|e| format!("Failed to serialize voice debug manifest: {e}"))?;
    write_private_file(&dir.join(MANIFEST_FILENAME), &json)
}

fn enforce_cap_locked(dir: &Path, samples: &mut VecDeque<VoiceDebugSample>, cap: usize) {
    while samples.len() > cap {
        if let Some(evicted) = samples.pop_back() {
            let _ = std::fs::remove_file(dir.join(&evicted.wav_filename));
        }
    }
}

fn store_sample_in_dir(
    dir: &Path,
    inner: &mut DebugInner,
    pcm_samples: &[f32],
    source: &str,
    model_id: Option<String>,
    transcript: String,
    expected_text: String,
) -> Result<Option<VoiceDebugSample>, String> {
    if !inner.mode.is_enabled() || pcm_samples.is_empty() {
        return Ok(None);
    }

    ensure_private_dir(dir)?;
    inner.next_seq += 1;
    let now_ms = current_timestamp_ms();
    let id = format!("sample-{}-{:04}", now_ms, inner.next_seq);
    let wav_filename = format!("{id}.wav");
    let wav_bytes = encode_pcm_f32_to_wav_i16(pcm_samples, TARGET_SAMPLE_RATE);
    write_private_file(&dir.join(&wav_filename), &wav_bytes)?;

    let (rms, peak, db, clipping) = compute_audio_level(pcm_samples);
    let duration_ms = (pcm_samples.len() as u64 * 1000) / TARGET_SAMPLE_RATE as u64;

    let sample = VoiceDebugSample {
        id,
        created_at_ms: now_ms,
        duration_ms,
        rms,
        peak,
        db,
        clipping,
        source: source.to_string(),
        model_id,
        transcript,
        expected_text: expected_text.trim().to_string(),
        wav_filename,
    };

    inner.samples.push_front(sample.clone());
    enforce_cap_locked(dir, &mut inner.samples, inner.mode.max_samples());
    save_manifest_locked(dir, &inner.samples)?;
    Ok(Some(sample))
}

/// Record a captured voice turn from `voice_session` when debug capture is enabled.
/// Never logs transcript content.
pub fn record_voice_turn_if_enabled(
    app: &AppHandle,
    pcm_samples: &[f32],
    model_id: Option<String>,
    transcript: String,
) {
    let debug_state = app.state::<VoiceDebugState>();
    if !debug_state.mode().is_enabled() {
        return;
    }

    let Ok(dir) = debug_capture_dir(app) else {
        return;
    };

    let mut inner = debug_state
        .inner
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if !inner.mode.is_enabled() {
        return;
    }

    match store_sample_in_dir(
        &dir,
        &mut inner,
        pcm_samples,
        "voice-turn",
        model_id,
        transcript,
        String::new(),
    ) {
        Ok(Some(sample)) => {
            log::info!(
                "Saved temporary debug voice turn (duration={}ms, samples_buffered={})",
                sample.duration_ms,
                inner.samples.len()
            );
            let _ = app.emit("voice-debug-updated", ());
        }
        Ok(None) => {}
        Err(err) => {
            log::warn!("Failed to store temporary debug voice turn: {err}");
        }
    }
}

fn build_status(app: &AppHandle, state: &VoiceDebugState) -> VoiceDebugStatus {
    let is_recording_sample = state
        .recorder
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some();
    let inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    let temp_dir_path = if inner.mode.is_enabled() {
        debug_capture_dir(app)
            .ok()
            .map(|p| p.to_string_lossy().to_string())
    } else {
        None
    };

    VoiceDebugStatus {
        mode: inner.mode,
        max_samples: inner.mode.max_samples(),
        sample_count: inner.samples.len(),
        is_recording_sample,
        temp_dir_path,
        samples: inner.samples.iter().cloned().collect(),
    }
}

// ── Tauri commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub fn get_voice_debug_status(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
) -> VoiceDebugStatus {
    build_status(&app, &debug_state)
}

#[tauri::command]
pub fn set_voice_debug_mode(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
    mode: VoiceDebugMode,
) -> Result<VoiceDebugStatus, String> {
    let dir = debug_capture_dir(&app)?;

    if !mode.is_enabled() {
        debug_state.stop_recorder_discard();
        {
            let mut inner = debug_state
                .inner
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            inner.mode = VoiceDebugMode::Off;
            inner.samples.clear();
        }
        wipe_dir(&dir);
        log::info!("Voice debug capture disabled and temporary files wiped");
        return Ok(build_status(&app, &debug_state));
    }

    ensure_private_dir(&dir)?;
    {
        let mut inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        inner.mode = mode;
        enforce_cap_locked(&dir, &mut inner.samples, mode.max_samples());
        save_manifest_locked(&dir, &inner.samples)?;
    }

    log::info!(
        "Voice debug capture enabled (mode={:?}, cap={})",
        mode,
        mode.max_samples()
    );
    Ok(build_status(&app, &debug_state))
}

#[tauri::command]
pub fn update_voice_debug_expected_text(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
    id: String,
    expected_text: String,
) -> Result<VoiceDebugStatus, String> {
    let dir = debug_capture_dir(&app)?;
    {
        let mut inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(sample) = inner.samples.iter_mut().find(|s| s.id == id) else {
            return Err("Debug voice sample not found".to_string());
        };
        sample.expected_text = expected_text.trim().to_string();
        if inner.mode.is_enabled() {
            save_manifest_locked(&dir, &inner.samples)?;
        }
    }
    Ok(build_status(&app, &debug_state))
}

#[tauri::command]
pub fn read_voice_debug_sample_wav_base64(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
    id: String,
) -> Result<String, String> {
    use base64::Engine;

    let wav_filename = {
        let inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        inner
            .samples
            .iter()
            .find(|s| s.id == id)
            .map(|s| s.wav_filename.clone())
            .ok_or_else(|| "Debug voice sample not found".to_string())?
    };

    let path = debug_capture_dir(&app)?.join(wav_filename);
    let bytes = std::fs::read(&path)
        .map_err(|e| format!("Failed to read temporary debug WAV: {e}"))?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[tauri::command]
pub fn delete_voice_debug_sample(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
    id: String,
) -> Result<VoiceDebugStatus, String> {
    let dir = debug_capture_dir(&app)?;
    {
        let mut inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = inner.samples.iter().position(|s| s.id == id) {
            if let Some(removed) = inner.samples.remove(pos) {
                let _ = std::fs::remove_file(dir.join(&removed.wav_filename));
            }
            if inner.mode.is_enabled() {
                save_manifest_locked(&dir, &inner.samples)?;
            }
        }
    }
    Ok(build_status(&app, &debug_state))
}

#[tauri::command]
pub fn clear_voice_debug_samples(
    app: AppHandle,
    debug_state: State<'_, VoiceDebugState>,
) -> Result<VoiceDebugStatus, String> {
    debug_state.stop_recorder_discard();
    let dir = debug_capture_dir(&app)?;
    {
        let mut inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        inner.samples.clear();
        wipe_dir(&dir);
        if inner.mode.is_enabled() {
            ensure_private_dir(&dir)?;
            save_manifest_locked(&dir, &inner.samples)?;
        }
    }
    log::info!("Cleared all temporary debug voice samples");
    Ok(build_status(&app, &debug_state))
}

fn run_sample_recorder_worker(
    app: AppHandle,
    shutdown: Arc<AtomicBool>,
    preferred_device: Option<String>,
    ready_tx: mpsc::SyncSender<Result<(), String>>,
) -> Vec<f32> {
    let host = cpal::default_host();
    let (device, fell_back) = match resolve_input_device(&host, preferred_device.as_deref()) {
        Ok(res) => res,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return Vec::new();
        }
    };

    let device_name = device
        .name()
        .unwrap_or_else(|_| "Default Microphone".to_string());
    let (tx, rx) = mpsc::channel::<Vec<f32>>();
    let (stream, sample_rate, _channels, _fmt) = match open_input_stream(&device, tx) {
        Ok(res) => res,
        Err(e) => {
            let _ = ready_tx.send(Err(e));
            return Vec::new();
        }
    };

    let _ = ready_tx.send(Ok(()));

    let mut resampler = FrameResampler::new(
        sample_rate as usize,
        TARGET_SAMPLE_RATE as usize,
        Duration::from_millis(32),
    );
    let mut pcm_16k: Vec<f32> = Vec::with_capacity(TARGET_SAMPLE_RATE as usize * 5);
    let mut meter_buf: Vec<f32> = Vec::with_capacity(2048);
    let started_at = Instant::now();
    let mut last_emit = Instant::now();

    while !shutdown.load(Ordering::Relaxed)
        && started_at.elapsed() < Duration::from_secs(MAX_SAMPLE_RECORDING_SECS)
    {
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(raw) => {
                meter_buf.extend_from_slice(&raw);
                resampler.push(&raw, |frame| {
                    pcm_16k.extend_from_slice(frame);
                });
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }

        if last_emit.elapsed() >= Duration::from_millis(MONITOR_EMIT_INTERVAL_MS) {
            let (rms, peak, db, clipping) = compute_audio_level(&meter_buf);
            meter_buf.clear();
            let _ = app.emit(
                "voice-debug-level",
                MicLevelPayload {
                    rms,
                    peak,
                    db,
                    clipping,
                    device_name: device_name.clone(),
                    fell_back_to_default: fell_back,
                    noise_floor_db: None,
                },
            );
            last_emit = Instant::now();
        }
    }

    resampler.flush(|frame| {
        pcm_16k.extend_from_slice(frame);
    });
    drop(stream);
    pcm_16k
}

#[tauri::command]
pub async fn start_debug_sample_recording(
    app: AppHandle,
    voice_state: State<'_, VoiceSessionState>,
    debug_state: State<'_, VoiceDebugState>,
) -> Result<VoiceDebugStatus, String> {
    if !debug_state.mode().is_enabled() {
        return Err("Enable temporary voice capture first before recording a sample.".into());
    }
    if voice_state.is_session_running() {
        return Err("Stop the active voice conversation before recording a diagnostic sample.".into());
    }

    voice_state.stop_monitor_sync();
    debug_state.stop_recorder_discard();

    let preferred = sync_selected_device_from_disk(&app, &voice_state);
    let shutdown = Arc::new(AtomicBool::new(false));
    let worker_shutdown = shutdown.clone();
    let worker_app = app.clone();
    let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<(), String>>(1);

    let worker = std::thread::spawn(move || {
        run_sample_recorder_worker(worker_app, worker_shutdown, preferred, ready_tx)
    });

    if let Err(err) = ready_rx
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "Timeout starting sample recorder".to_string())?
    {
        shutdown.store(true, Ordering::SeqCst);
        let _ = worker.join();
        return Err(err);
    }

    {
        let mut lock = debug_state
            .recorder
            .lock()
            .map_err(|e| e.to_string())?;
        *lock = Some(SampleRecorderHandle {
            shutdown,
            worker: Some(worker),
        });
    }

    Ok(build_status(&app, &debug_state))
}

#[tauri::command]
pub async fn stop_debug_sample_recording(
    app: AppHandle,
    whisper_state: State<'_, WhisperModelState>,
    debug_state: State<'_, VoiceDebugState>,
    expected_text: Option<String>,
) -> Result<VoiceDebugStatus, String> {
    let handle = {
        let mut lock = debug_state
            .recorder
            .lock()
            .map_err(|e| e.to_string())?;
        lock.take()
    };

    let Some(mut handle) = handle else {
        return Ok(build_status(&app, &debug_state));
    };

    handle.shutdown.store(true, Ordering::SeqCst);
    let pcm_samples = tokio::task::spawn_blocking(move || {
        handle
            .worker
            .take()
            .and_then(|w| w.join().ok())
            .unwrap_or_default()
    })
    .await
    .map_err(|e| format!("Sample recorder task error: {e}"))?;

    if pcm_samples.is_empty() {
        return Err("No audio was captured.".into());
    }

    let model_id = whisper_state.loaded_model_id();
    let transcript = if whisper_state.is_loaded() {
        crate::whisper::transcribe_pcm(
            &whisper_state,
            pcm_samples.clone(),
            Some("ja".to_string()),
            None,
        )
        .await
        .unwrap_or_default()
    } else {
        String::new()
    };

    let dir = debug_capture_dir(&app)?;
    {
        let mut inner = debug_state
            .inner
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        store_sample_in_dir(
            &dir,
            &mut inner,
            &pcm_samples,
            "manual-sample",
            model_id,
            transcript,
            expected_text.unwrap_or_default(),
        )?;
    }

    Ok(build_status(&app, &debug_state))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "tama-voice-debug-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ))
    }

    #[test]
    fn wav_encoder_produces_valid_riff_pcm16_header_and_clamps_samples() {
        let samples = vec![0.0_f32, 0.5, -1.5, 1.5, f32::NAN];
        let wav = encode_pcm_f32_to_wav_i16(&samples, 16000);

        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(wav.len(), 44 + samples.len() * 2);

        let sample_rate = u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]);
        let data_size = u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]);
        assert_eq!(sample_rate, 16000);
        assert_eq!(data_size, (samples.len() * 2) as u32);

        let s2 = i16::from_le_bytes([wav[48], wav[49]]);
        let s3 = i16::from_le_bytes([wav[50], wav[51]]);
        let s4 = i16::from_le_bytes([wav[52], wav[53]]);
        assert_eq!(s2, -i16::MAX);
        assert_eq!(s3, i16::MAX);
        assert_eq!(s4, 0);
    }

    #[cfg(unix)]
    #[test]
    fn private_dir_uses_0700_permissions_on_unix() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_test_dir("perms");
        ensure_private_dir(&dir).expect("create private dir");

        let mode = std::fs::metadata(&dir)
            .expect("dir metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);

        wipe_dir(&dir);
        assert!(!dir.exists());
    }

    #[test]
    fn ring_buffer_evicts_oldest_wav_beyond_5_and_sample_mode_caps_at_30() {
        let dir = temp_test_dir("caps");
        let mut inner = DebugInner {
            mode: VoiceDebugMode::Ring5,
            ..Default::default()
        };

        let pcm = vec![0.05_f32; 1600];
        let mut first_wav = String::new();
        for idx in 0..7 {
            let stored = store_sample_in_dir(
                &dir,
                &mut inner,
                &pcm,
                "voice-turn",
                Some("base".to_string()),
                format!("turn-{idx}"),
                String::new(),
            )
            .expect("store ring sample")
            .expect("sample returned");
            if idx == 0 {
                first_wav = stored.wav_filename;
            }
        }

        assert_eq!(inner.samples.len(), MAX_RING_SAMPLES);
        assert!(!dir.join(&first_wav).exists(), "evicted WAV must be deleted");

        // Switch to Sample30 mode and verify cap at 30 with ground truth persisted in temp manifest
        inner.mode = VoiceDebugMode::Sample30;
        for idx in 0..32 {
            store_sample_in_dir(
                &dir,
                &mut inner,
                &pcm,
                "manual-sample",
                Some("small-q5_1".to_string()),
                format!("asr-{idx}"),
                format!("expected-{idx}"),
            )
            .expect("store manual sample");
        }
        assert_eq!(inner.samples.len(), MAX_RECORDED_SAMPLES);
        assert_eq!(inner.samples.front().unwrap().expected_text, "expected-31");

        let manifest_raw =
            std::fs::read_to_string(dir.join(MANIFEST_FILENAME)).expect("read manifest");
        let parsed: Vec<VoiceDebugSample> =
            serde_json::from_str(&manifest_raw).expect("parse manifest");
        assert_eq!(parsed.len(), MAX_RECORDED_SAMPLES);
        assert_eq!(parsed[0].expected_text, "expected-31");

        wipe_dir(&dir);
        assert!(!dir.exists());
    }

    #[test]
    fn voice_debug_state_recorder_lock_does_not_deadlock_when_reading_status() {
        let state = VoiceDebugState::new();
        let shutdown = Arc::new(AtomicBool::new(false));
        let worker = std::thread::spawn(Vec::new);
        {
            let mut lock = state.recorder.lock().expect("lock recorder");
            *lock = Some(SampleRecorderHandle {
                shutdown,
                worker: Some(worker),
            });
        }
        // Re-acquiring recorder lock (as `build_status` does) must succeed without deadlocking.
        let is_recording = state.recorder.lock().expect("re-lock recorder").is_some();
        assert!(is_recording);
        state.stop_recorder_discard();
        assert!(!state.recorder.lock().expect("check stopped").is_some());
    }
}
