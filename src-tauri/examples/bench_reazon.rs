use std::path::PathBuf;
use std::time::Instant;

use app_lib::reazon::{DecodingMethod, ReazonDecodeOptions, ReazonRecognizer};
use serde::Deserialize;

#[derive(Deserialize)]
struct SampleEntry {
    index: usize,
    #[serde(rename = "wavFilename")]
    wav: String,
    #[serde(rename = "micSource")]
    mic_source: String,
    #[serde(rename = "durationMs")]
    duration_ms: u64,
    #[serde(rename = "expectedText")]
    expected: String,
}

fn read_wav_f32(path: &std::path::Path) -> Result<Vec<f32>, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(format!("invalid wav header: {}", path.display()));
    }
    let mut pos = 12usize;
    let mut audio_format = 1u16;
    let mut bits_per_sample = 16u16;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]]) as usize;
        let data_start = pos + 8;
        let data_end = (data_start + size).min(bytes.len());
        if id == b"fmt " && size >= 16 {
            audio_format = u16::from_le_bytes([bytes[data_start], bytes[data_start + 1]]);
            bits_per_sample = u16::from_le_bytes([bytes[data_start + 14], bytes[data_start + 15]]);
        } else if id == b"data" {
            let slice = &bytes[data_start..data_end];
            return match (audio_format, bits_per_sample) {
                (1, 16) => Ok(slice
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0)
                    .collect()),
                (3, 32) => Ok(slice
                    .chunks_exact(4)
                    .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
                    .collect()),
                _ => Err(format!("unsupported wav format={audio_format} bits={bits_per_sample}")),
            };
        }
        pos = data_start + size + (size % 2);
    }
    Err(format!("missing data chunk in {}", path.display()))
}

fn norm_ja(s: &str) -> Vec<char> {
    s.chars()
        .filter(|&c| {
            !c.is_whitespace()
                && !matches!(c, '。' | '、' | '！' | '？' | '!' | '?' | '.' | ',' | '「' | '」' | '・')
        })
        .collect()
}

fn levenshtein(a: &[char], b: &[char]) -> usize {
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0usize; b.len() + 1];
    for (i, &ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, &cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

fn run_config(
    label: &str,
    rec: &mut ReazonRecognizer,
    samples_dir: &std::path::Path,
    samples: &[SampleEntry],
    opts: ReazonDecodeOptions,
    sherpa_ref: &serde_json::Value,
    print_rows: bool,
) {
    let mut total_dist = 0usize;
    let mut total_ref = 0usize;
    let mut wired_dist = 0usize;
    let mut wired_ref = 0usize;
    let mut bt_dist = 0usize;
    let mut bt_ref = 0usize;
    let mut exact = 0usize;
    let mut wired_exact = 0usize;
    let mut sherpa_match = 0usize;
    let mut total_ms = 0u128;
    let mut total_audio_ms = 0u64;

    let sherpa_rows = sherpa_ref["reazon-int8-beam4"]["rows"].as_array();

    for (idx, s) in samples.iter().enumerate() {
        let pcm = read_wav_f32(&samples_dir.join(&s.wav)).expect("read wav");
        let t0 = Instant::now();
        let res = rec.transcribe(&pcm, opts).expect("transcribe");
        let elapsed_ms = t0.elapsed().as_millis();
        total_ms += elapsed_ms;
        total_audio_ms += s.duration_ms;

        let ref_c = norm_ja(&s.expected);
        let hyp_c = norm_ja(&res.text);
        let d = levenshtein(&ref_c, &hyp_c);
        total_dist += d;
        total_ref += ref_c.len();
        if d == 0 {
            exact += 1;
        }
        if s.mic_source == "wired-headset" {
            wired_dist += d;
            wired_ref += ref_c.len();
            if d == 0 {
                wired_exact += 1;
            }
        } else {
            bt_dist += d;
            bt_ref += ref_c.len();
        }

        let sherpa_txt = sherpa_rows
            .and_then(|arr| arr.get(idx))
            .and_then(|v| v["transcript"].as_str())
            .unwrap_or("");
        if res.text == sherpa_txt {
            sherpa_match += 1;
        }

        if print_rows {
            let mark = if res.text == sherpa_txt { "==" } else { "!=" };
            println!(
                "  #{:2} {:4} {:4}ms | rust={} | sherpa={} [{}]",
                s.index,
                &s.mic_source[..4],
                elapsed_ms,
                res.text,
                sherpa_txt,
                mark
            );
        }
    }

    let rtf = (total_ms as f64) / (total_audio_ms as f64);
    println!(
        "[{label:30}] CER={:5.1}% (wired={:4.1}%, bt={:5.1}%) exact={:2}/18 (wired={}/5) sherpa_exact={:2}/18 avg={:4}ms RTF={:.3}",
        total_dist as f64 / total_ref as f64 * 100.0,
        wired_dist as f64 / wired_ref as f64 * 100.0,
        bt_dist as f64 / bt_ref as f64 * 100.0,
        exact,
        wired_exact,
        sherpa_match,
        total_ms / samples.len() as u128,
        rtf
    );
}

fn main() {
    let home = std::env::var("HOME").expect("HOME");
    let model_dir = PathBuf::from(&home).join(".cache/tama-test/reazon-dev");
    let samples_dir = PathBuf::from(&home).join(".cache/tama-test/voice-samples");
    let sherpa_path = PathBuf::from(&home).join(".cache/tama-test/stt-bench/reazon-results.json");

    let samples: Vec<SampleEntry> = serde_json::from_str(
        &std::fs::read_to_string(samples_dir.join("manifest.json")).expect("manifest"),
    )
    .expect("parse manifest");
    let sherpa_ref: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(&sherpa_path).expect("reazon-results.json"),
    )
    .expect("parse sherpa ref");

    let t0 = Instant::now();
    let mut rec_int8 = ReazonRecognizer::load(
        &model_dir.join("encoder-epoch-99-avg-1.int8.onnx"),
        &model_dir.join("decoder-epoch-99-avg-1.int8.onnx"),
        &model_dir.join("joiner-epoch-99-avg-1.int8.onnx"),
        &model_dir.join("tokens.txt"),
        3,
    )
    .expect("load int8");
    println!("Loaded INT8 in {:.2}s: {}", t0.elapsed().as_secs_f32(), rec_int8.summary());

    run_config(
        "int8 beam=4 (baseline)",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            ..Default::default()
        },
        &sherpa_ref,
        true,
    );

    run_config(
        "int8 greedy",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::Greedy,
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );

    run_config(
        "int8 beam=8",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 8 },
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );

    run_config(
        "int8 beam=4 pad=400ms",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            pad_silence_ms: 400,
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );

    run_config(
        "int8 beam=4 hpf=70 norm=0.8",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            high_pass_hz: Some(70.0),
            normalize_target_peak: Some(0.8),
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );

    run_config(
        "int8 beam=4 blank_pen=-0.5",
        &mut rec_int8,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            blank_penalty: -0.5,
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );

    drop(rec_int8);

    let t1 = Instant::now();
    let mut rec_hybrid = ReazonRecognizer::load(
        &model_dir.join("encoder-epoch-99-avg-1.int8.onnx"),
        &model_dir.join("decoder-epoch-99-avg-1.onnx"),
        &model_dir.join("joiner-epoch-99-avg-1.onnx"),
        &model_dir.join("tokens.txt"),
        3,
    )
    .expect("load hybrid");
    println!("Loaded Hybrid (enc INT8 + dec/join FP32) in {:.2}s", t1.elapsed().as_secs_f32());

    run_config(
        "hybrid beam=4",
        &mut rec_hybrid,
        &samples_dir,
        &samples,
        ReazonDecodeOptions {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            ..Default::default()
        },
        &sherpa_ref,
        false,
    );
}
