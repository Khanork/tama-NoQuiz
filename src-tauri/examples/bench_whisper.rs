//! Benchmark local whisper-rs CPU models (small, small-q5_1, base) on 16kHz mono PCM files.
//! Run with: cargo run --release --example bench_whisper -- <audio_dir> <model_path> [model_path...]

use std::env;
use std::fs;
use std::path::Path;
use std::time::Instant;
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

fn load_pcm16_wav_as_f32(path: &Path) -> Result<Vec<f32>, String> {
    let bytes = fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(format!("not a RIFF/WAVE file: {}", path.display()));
    }
    // Locate "data" chunk
    let mut offset = 12usize;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        offset += 8;
        if id == b"data" {
            let end = (offset + size).min(bytes.len());
            let samples: Vec<f32> = bytes[offset..end]
                .chunks_exact(2)
                .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                .collect();
            return Ok(samples);
        }
        offset = offset.saturating_add(size);
    }
    Err(format!("missing data chunk in {}", path.display()))
}

fn run_single(
    state: &mut whisper_rs::WhisperState,
    audio: &[f32],
    threads: i32,
    initial_prompt: Option<&str>,
) -> Result<(u128, String, f32), String> {
    if app_lib::whisper::pcm_rms(audio) < app_lib::whisper::MIN_SPEECH_RMS {
        return Ok((0, String::new(), 1.0));
    }
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(Some("ja"));
    params.set_n_threads(threads);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    params.set_no_timestamps(true);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    params.set_temperature(0.0);
    params.set_single_segment(false);
    if let Some(prompt) = initial_prompt {
        params.set_initial_prompt(prompt);
    }

    let t0 = Instant::now();
    state
        .full(params, audio)
        .map_err(|e| format!("whisper full failed: {e}"))?;
    let elapsed_ms = t0.elapsed().as_millis();

    let mut text = String::new();
    let mut max_nsp: f32 = 0.0;
    for seg in state.as_iter() {
        let nsp = seg.no_speech_probability();
        if nsp > max_nsp {
            max_nsp = nsp;
        }
        if nsp >= app_lib::whisper::MAX_SEGMENT_NO_SPEECH_PROB {
            continue;
        }
        text.push_str(&seg.to_string());
    }
    Ok((elapsed_ms, text.trim().to_string(), max_nsp))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 3 {
        eprintln!("Usage: bench_whisper <audio_dir> <model_path> [model_path...]");
        std::process::exit(1);
    }

    let audio_dir = Path::new(&args[1]);
    let mut wav_paths: Vec<_> = fs::read_dir(audio_dir)
        .expect("read audio_dir")
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("wav"))
        .collect();
    wav_paths.sort();

    let clips: Vec<(String, Vec<f32>, f64)> = wav_paths
        .iter()
        .map(|p| {
            let pcm = load_pcm16_wav_as_f32(p).expect("load wav");
            let dur_s = pcm.len() as f64 / 16000.0;
            let name = p.file_stem().unwrap().to_string_lossy().to_string();
            (name, pcm, dur_s)
        })
        .collect();

    let logical = std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4)
        .max(1);
    let physical = {
        #[cfg(target_os = "linux")]
        {
            let mut cores = std::collections::HashSet::new();
            if let Ok(entries) = fs::read_dir("/sys/devices/system/cpu") {
                for entry in entries.flatten() {
                    let name = entry.file_name();
                    let Some(s) = name.to_str() else { continue };
                    let Some(num) = s.strip_prefix("cpu") else { continue };
                    if num.is_empty() || !num.chars().all(|c| c.is_ascii_digit()) {
                        continue;
                    }
                    let topo = entry.path().join("topology");
                    if let Ok(cid) = fs::read_to_string(topo.join("core_id")) {
                        if let Ok(c) = cid.trim().parse::<u32>() {
                            let pkg = fs::read_to_string(topo.join("physical_package_id"))
                                .ok()
                                .and_then(|p| p.trim().parse::<u32>().ok())
                                .unwrap_or(0);
                            cores.insert((pkg, c));
                        }
                    }
                }
            }
            if cores.is_empty() {
                (logical / 2).max(1)
            } else {
                cores.len() as u32
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            (logical / 2).max(1)
        }
    };
    let max_default = physical.clamp(1, logical);
    let min_default = 2u32.min(max_default);
    let default_threads = logical
        .saturating_sub(physical)
        .saturating_sub(1)
        .clamp(min_default, max_default) as i32;
    let threads = env::var("WHISPER_THREADS")
        .ok()
        .and_then(|v| v.parse::<i32>().ok())
        .filter(|&n| n >= 1)
        .unwrap_or(default_threads);
    let prompt_only = env::var("WHISPER_BENCH_PROMPT_ONLY").ok().as_deref() == Some("1");
    println!(
        "CPU logical={logical}, physical={physical}, whisper threads={threads}, clips={}",
        clips.len()
    );

    let prompt_env = env::var("WHISPER_PROMPT").ok();
    let default_prompt = "趣味は漫画を読むことです。アイスコーヒーをひとつください。いいえ、日本にいません。今ベトナムにいます。京都、のどが痛い、よろしくお願いします。";
    let active_prompt: Option<&str> = match prompt_env.as_deref() {
        Some("") => None,
        Some(custom) => Some(custom),
        None => Some(default_prompt),
    };

    for model_path in &args[2..] {
        let path = Path::new(model_path);
        let size_mb = fs::metadata(path).map(|m| m.len() as f64 / (1024.0 * 1024.0)).unwrap_or(0.0);
        println!("\n=== MODEL: {} ({:.1} MB) ===", path.file_name().unwrap().to_string_lossy(), size_mb);

        let load_t0 = Instant::now();
        let ctx = WhisperContext::new_with_params(
            model_path,
            WhisperContextParameters::default(),
        )
        .expect("load whisper model");
        let load_ms = load_t0.elapsed().as_millis();

        let state_t0 = Instant::now();
        let mut state = ctx.create_state().expect("create_state");
        let state_ms = state_t0.elapsed().as_millis();
        println!("  load_ms={load_ms}, create_state_ms={state_ms}");

        // Warmup on first clip
        let _ = run_single(&mut state, &clips[0].1, threads, None);

        let total_audio_s: f64 = clips.iter().map(|(_, _, dur_s)| *dur_s).sum();

        // Measure 1: Reusable state, NO initial_prompt
        let mut total_ms: u128 = 0;
        if !prompt_only {
            println!("  -- Reusable state (no prompt) --");
            for (name, pcm, dur_s) in &clips {
                let (ms, text, _nsp) = run_single(&mut state, pcm, threads, None).expect("transcribe");
                total_ms += ms;
                println!("    [{name}] ({dur_s:.2}s) -> {ms}ms (RTF={:.2}) | {text}", (ms as f64 / 1000.0) / dur_s);
            }
            println!(
                "  Summary (no prompt): total_audio={total_audio_s:.2}s, total_ms={total_ms}ms, avg_ms={:.0}ms, RTF={:.3}",
                total_ms as f64 / clips.len() as f64,
                (total_ms as f64 / 1000.0) / total_audio_s
            );
        }

        // Measure 2: Reusable state, WITH initial_prompt
        let mut total_ms_p: u128 = 0;
        println!("  -- Reusable state (with initial_prompt) --");
        for (name, pcm, dur_s) in &clips {
            let (ms, raw_text, nsp) = run_single(&mut state, pcm, threads, active_prompt).expect("transcribe");
            let filtered = app_lib::whisper::filter_whisper_hallucination_with_prompt(&raw_text, active_prompt);
            total_ms_p += ms;
            println!(
                "    [{name}] ({dur_s:.2}s) -> {ms}ms | nsp={nsp:.2} | raw={raw_text} | filtered={filtered}"
            );
        }
        println!(
            "  Summary (with prompt): total_ms={total_ms_p}ms, avg_ms={:.0}ms, RTF={:.3}",
            total_ms_p as f64 / clips.len() as f64,
            (total_ms_p as f64 / 1000.0) / total_audio_s
        );

        // Measure 3: Fresh create_state per clip overhead
        if !prompt_only {
            let fresh_t0 = Instant::now();
            for (_name, pcm, _dur_s) in &clips {
                let mut fresh = ctx.create_state().expect("create_state");
                let _ = run_single(&mut fresh, pcm, threads, None).expect("transcribe");
            }
            let fresh_total_ms = fresh_t0.elapsed().as_millis();
            println!("  Fresh create_state total_ms={fresh_total_ms}ms (delta vs reusable: {:+}ms)", fresh_total_ms as i128 - total_ms as i128);
        }
    }
}
