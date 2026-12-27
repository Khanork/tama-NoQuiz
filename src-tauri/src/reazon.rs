use std::collections::HashMap;
use std::f64::consts::PI;
use std::path::Path;

use ndarray::{Array1, Array2, Array3};
use ort::session::{builder::GraphOptimizationLevel, Session};
use ort::value::Value;
use realfft::RealFftPlanner;

use crate::whisper::{
    AsrConfidence, AsrTokenSpan, TranscriptionResult, ASR_LOW_CONFIDENCE_AVG_LOGPROB,
    ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB, ASR_LOW_CONFIDENCE_SPAN_PROB,
};

pub const REAZON_SAMPLE_RATE: usize = 16_000;
const FBANK_NUM_BINS: usize = 80;
const FBANK_WINDOW_SIZE: usize = 400; // 25 ms at 16 kHz
const FBANK_WINDOW_SHIFT: usize = 160; // 10 ms at 16 kHz
const FBANK_FFT_SIZE: usize = 512;
const FBANK_PREEMPH: f32 = 0.97;
const FBANK_LOW_FREQ: f64 = 20.0;
const FBANK_HIGH_FREQ: f64 = 7600.0; // Nyquist (8000) - 400

const DEFAULT_CONTEXT_SIZE: usize = 2;
const DEFAULT_BLANK_ID: i64 = 0;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum DecodingMethod {
    Greedy,
    ModifiedBeamSearch { beam_size: usize },
}

#[derive(Clone, Copy, Debug)]
pub struct ReazonDecodeOptions {
    pub method: DecodingMethod,
    pub blank_penalty: f32,
    pub pad_silence_ms: u32,
    pub high_pass_hz: Option<f32>,
    pub normalize_target_peak: Option<f32>,
    pub normalize_max_gain_db: f32,
}

impl Default for ReazonDecodeOptions {
    fn default() -> Self {
        Self {
            method: DecodingMethod::ModifiedBeamSearch { beam_size: 4 },
            blank_penalty: 0.0,
            pad_silence_ms: 0,
            high_pass_hz: None,
            normalize_target_peak: None,
            normalize_max_gain_db: 12.0,
        }
    }
}

/// Precomputed Kaldi-compatible 80-dim log-mel filterbank extractor
/// matching `kaldi-native-fbank` / `sherpa-onnx` defaults (`snip_edges=false`,
/// `dither=0`, `povey` window, `remove_dc_offset=true`, `preemphasis=0.97`).
pub struct KaldiFbank {
    povey_window: Vec<f32>,
    /// Sparse mel filterbank weights: for each mel bin, `(fft_bin_index, weight)`.
    mel_bins: Vec<Vec<(usize, f32)>>,
}

impl KaldiFbank {
    pub fn new() -> Self {
        let povey_window: Vec<f32> = (0..FBANK_WINDOW_SIZE)
            .map(|i| {
                let a = 2.0 * PI / (FBANK_WINDOW_SIZE - 1) as f64;
                (0.5 - 0.5 * (a * i as f64).cos()).powf(0.85) as f32
            })
            .collect();

        let mel = |hz: f64| 1127.0 * (1.0 + hz / 700.0).ln();
        let mel_low = mel(FBANK_LOW_FREQ);
        let mel_high = mel(FBANK_HIGH_FREQ);
        let mel_delta = (mel_high - mel_low) / (FBANK_NUM_BINS + 1) as f64;
        let fft_bin_width = REAZON_SAMPLE_RATE as f64 / FBANK_FFT_SIZE as f64;
        let num_fft_bins = FBANK_FFT_SIZE / 2; // 256 (Nyquist bin 256 is above 7600 Hz)

        let mut mel_bins = Vec::with_capacity(FBANK_NUM_BINS);
        for b in 0..FBANK_NUM_BINS {
            let left_mel = mel_low + (b as f64) * mel_delta;
            let center_mel = mel_low + ((b + 1) as f64) * mel_delta;
            let right_mel = mel_low + ((b + 2) as f64) * mel_delta;

            let mut weights = Vec::new();
            for k in 0..num_fft_bins {
                let m = mel(fft_bin_width * k as f64);
                if m > left_mel && m < right_mel {
                    let w = if m <= center_mel {
                        (m - left_mel) / (center_mel - left_mel)
                    } else {
                        (right_mel - m) / (right_mel - center_mel)
                    };
                    if w > 0.0 {
                        weights.push((k, w as f32));
                    }
                }
            }
            mel_bins.push(weights);
        }

        Self {
            povey_window,
            mel_bins,
        }
    }

    /// Compute `(num_frames, 80)` log-mel filterbank features from 16 kHz mono f32 PCM.
    pub fn compute(&self, samples: &[f32]) -> Array2<f32> {
        let num_samples = samples.len();
        if num_samples == 0 {
            return Array2::zeros((0, FBANK_NUM_BINS));
        }

        // Kaldi `NumFrames` with `snip_edges = false`:
        // (num_samples + frame_shift / 2) / frame_shift
        let num_frames = (num_samples + FBANK_WINDOW_SHIFT / 2) / FBANK_WINDOW_SHIFT;
        if num_frames == 0 {
            return Array2::zeros((0, FBANK_NUM_BINS));
        }

        let mut planner = RealFftPlanner::<f32>::new();
        let r2c = planner.plan_fft_forward(FBANK_FFT_SIZE);
        let mut fft_in = r2c.make_input_vec();
        let mut fft_out = r2c.make_output_vec();
        let mut scratch = r2c.make_scratch_vec();

        let mut features = vec![0.0_f32; num_frames * FBANK_NUM_BINS];
        let mut frame = [0.0_f32; FBANK_WINDOW_SIZE];
        let mut power = [0.0_f32; FBANK_FFT_SIZE / 2 + 1];

        for m in 0..num_frames {
            let mid = (m * FBANK_WINDOW_SHIFT + FBANK_WINDOW_SHIFT / 2) as isize;
            let begin = mid - (FBANK_WINDOW_SIZE / 2) as isize;

            // Extract frame with Kaldi reflection padding at boundaries.
            let mut sum = 0.0_f64;
            for (j, slot) in frame.iter_mut().enumerate() {
                let raw_idx = begin + j as isize;
                let idx = reflect_index(raw_idx, num_samples);
                let val = samples[idx];
                *slot = val;
                sum += val as f64;
            }

            // 1. Remove DC offset
            let mean = (sum / FBANK_WINDOW_SIZE as f64) as f32;
            for slot in frame.iter_mut() {
                *slot -= mean;
            }

            // 2. Pre-emphasis (in-place from back to front, matching Kaldi)
            for j in (1..FBANK_WINDOW_SIZE).rev() {
                frame[j] -= FBANK_PREEMPH * frame[j - 1];
            }
            frame[0] -= FBANK_PREEMPH * frame[0];

            // 3. Apply Povey window & zero-pad to 512
            for j in 0..FBANK_WINDOW_SIZE {
                fft_in[j] = frame[j] * self.povey_window[j];
            }
            fft_in[FBANK_WINDOW_SIZE..FBANK_FFT_SIZE].fill(0.0);

            // 4. Real FFT -> power spectrum
            let _ = r2c.process_with_scratch(&mut fft_in, &mut fft_out, &mut scratch);
            for (k, c) in fft_out.iter().enumerate() {
                power[k] = c.re * c.re + c.im * c.im;
            }

            // 5. Apply Mel filterbank & take natural log
            let row = &mut features[m * FBANK_NUM_BINS..(m + 1) * FBANK_NUM_BINS];
            for (b, weights) in self.mel_bins.iter().enumerate() {
                let mut energy = 0.0_f32;
                for &(k, w) in weights {
                    energy += w * power[k];
                }
                row[b] = energy.max(f32::EPSILON).ln();
            }
        }

        Array2::from_shape_vec((num_frames, FBANK_NUM_BINS), features)
            .expect("fbank feature buffer shape mismatch")
    }
}

/// Reflect an out-of-bounds sample index into `[0, len - 1]` matching Kaldi's
/// `ExtractWindow` (`snip_edges = false`).
#[inline]
fn reflect_index(mut idx: isize, len: usize) -> usize {
    if len <= 1 {
        return 0;
    }
    let n = len as isize;
    while idx < 0 || idx >= n {
        if idx < 0 {
            idx = -idx - 1;
        } else {
            idx = 2 * n - 1 - idx;
        }
    }
    idx as usize
}

/// Optional lightweight audio preprocessing (zero-overhead when disabled).
pub fn preprocess_pcm(samples: &[f32], opts: &ReazonDecodeOptions) -> Vec<f32> {
    let pad_samples = ((opts.pad_silence_ms as usize) * REAZON_SAMPLE_RATE) / 1000;
    let mut out = Vec::with_capacity(samples.len() + pad_samples);
    out.extend_from_slice(samples);

    // Optional first-order high-pass filter to attenuate low-frequency fan/wind hum.
    if let Some(cutoff_hz) = opts.high_pass_hz {
        if cutoff_hz > 0.0 && cutoff_hz < (REAZON_SAMPLE_RATE as f32 * 0.45) && !out.is_empty() {
            let dt = 1.0_f64 / REAZON_SAMPLE_RATE as f64;
            let rc = 1.0_f64 / (2.0 * PI * cutoff_hz as f64);
            let alpha = (rc / (rc + dt)) as f32;
            let mut prev_x = out[0];
            let mut prev_y = 0.0_f32;
            out[0] = 0.0;
            for x in out.iter_mut().skip(1) {
                let curr_x = *x;
                let y = alpha * (prev_y + curr_x - prev_x);
                prev_x = curr_x;
                prev_y = y;
                *x = y;
            }
        }
    }

    // Optional gentle peak normalization with bounded max gain.
    if let Some(target_peak) = opts.normalize_target_peak {
        let peak = out
            .iter()
            .copied()
            .map(f32::abs)
            .fold(0.0_f32, f32::max);
        if peak > 1e-4 && peak < target_peak {
            let max_gain = 10.0_f32.powf(opts.normalize_max_gain_db / 20.0);
            let gain = (target_peak / peak).min(max_gain);
            if gain > 1.01 {
                for s in out.iter_mut() {
                    *s = (*s * gain).clamp(-1.0, 1.0);
                }
            }
        }
    }

    if pad_samples > 0 {
        out.resize(out.len() + pad_samples, 0.0);
    }

    out
}

/// Parse `tokens.txt` (`<token><whitespace><id>`) into an indexed `Vec<String>`.
pub fn parse_tokens_file(contents: &str) -> Result<(Vec<String>, i64), String> {
    let mut pairs: Vec<(usize, String)> = Vec::new();
    let mut max_id = 0usize;
    let mut blank_id = DEFAULT_BLANK_ID;

    for (line_no, raw_line) in contents.lines().enumerate() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        let Some((token_part, id_part)) = line.rsplit_once(|c: char| c.is_ascii_whitespace()) else {
            return Err(format!("Malformed tokens.txt line {}", line_no + 1));
        };
        let id: usize = id_part
            .trim()
            .parse()
            .map_err(|e| format!("Invalid token id on line {}: {e}", line_no + 1))?;
        if token_part == "<blk>" {
            blank_id = id as i64;
        }
        if id > max_id {
            max_id = id;
        }
        pairs.push((id, token_part.to_string()));
    }

    if pairs.is_empty() {
        return Err("tokens.txt is empty".to_string());
    }

    let mut table = vec![String::new(); max_id + 1];
    for (id, tok) in pairs {
        table[id] = tok;
    }

    Ok((table, blank_id))
}

fn build_ort_session(path: &Path, intra_threads: usize) -> Result<Session, String> {
    Session::builder()
        .map_err(|e| format!("Failed to create ONNX session builder: {e}"))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| format!("Failed to set ONNX optimization level: {e}"))?
        .with_intra_threads(intra_threads.max(1))
        .map_err(|e| format!("Failed to set ONNX intra threads: {e}"))?
        .with_inter_threads(1)
        .map_err(|e| format!("Failed to set ONNX inter threads: {e}"))?
        .commit_from_file(path)
        .map_err(|e| format!("Failed to load ONNX model '{}': {e}", path.display()))
}

#[derive(Clone)]
struct Hypothesis {
    ys: Vec<i64>,
    log_prob: f64,
    token_probs: Vec<(i64, f32)>,
}

#[inline]
fn log_add_exp(a: f64, b: f64) -> f64 {
    if a == f64::NEG_INFINITY {
        return b;
    }
    if b == f64::NEG_INFINITY {
        return a;
    }
    let m = a.max(b);
    m + ((a - m).exp() + (b - m).exp()).ln()
}

fn log_softmax_row(logits: &[f32]) -> Vec<f32> {
    if logits.is_empty() {
        return Vec::new();
    }
    let max_val = logits
        .iter()
        .copied()
        .fold(f32::NEG_INFINITY, f32::max);
    let mut sum_exp = 0.0_f64;
    for &x in logits {
        sum_exp += ((x - max_val) as f64).exp();
    }
    let log_denom = max_val as f64 + sum_exp.ln();
    logits.iter().map(|&x| (x as f64 - log_denom) as f32).collect()
}

fn is_special_token(tok: &str) -> bool {
    tok.is_empty() || (tok.starts_with('<') && tok.ends_with('>'))
}

pub fn compute_reazon_confidence(
    emitted: &[(i64, f32)],
    tokens: &[String],
) -> Option<AsrConfidence> {
    let mut spans: Vec<AsrTokenSpan> = Vec::new();
    for &(id, prob) in emitted {
        let Some(tok) = tokens.get(id as usize) else {
            continue;
        };
        if is_special_token(tok) {
            continue;
        }
        let cleaned = tok.replace('▁', " ");
        let trimmed = cleaned.trim();
        if trimmed.is_empty() {
            continue;
        }
        let p = if prob.is_finite() {
            prob.clamp(1e-6, 1.0)
        } else {
            1e-6
        };
        spans.push(AsrTokenSpan {
            text: trimmed.to_string(),
            prob: p,
        });
    }

    if spans.is_empty() {
        return None;
    }

    let mut sum_logprob = 0.0_f64;
    let mut min_token_prob = 1.0_f32;
    let mut low_confidence_spans = Vec::new();

    for span in &spans {
        sum_logprob += (span.prob as f64).ln();
        if span.prob < min_token_prob {
            min_token_prob = span.prob;
        }
        if span.prob < ASR_LOW_CONFIDENCE_SPAN_PROB {
            low_confidence_spans.push(span.clone());
        }
    }

    let avg_logprob = (sum_logprob / spans.len() as f64) as f32;
    let low_confidence = avg_logprob < ASR_LOW_CONFIDENCE_AVG_LOGPROB
        || min_token_prob < ASR_LOW_CONFIDENCE_MIN_TOKEN_PROB;

    Some(AsrConfidence {
        avg_logprob,
        min_token_prob,
        no_speech_prob: 0.0,
        low_confidence,
        low_confidence_spans,
    })
}

pub struct ReazonRecognizer {
    encoder: Session,
    decoder: Session,
    joiner: Session,
    fbank: KaldiFbank,
    tokens: Vec<String>,
    blank_id: i64,
    context_size: usize,
    encoder_in_x: String,
    encoder_in_lens: String,
    encoder_out_name: String,
    encoder_out_lens_name: String,
    decoder_in_y: String,
    decoder_out_name: String,
    joiner_in_enc: String,
    joiner_in_dec: String,
    joiner_out_name: String,
    intra_threads: usize,
}

impl ReazonRecognizer {
    pub fn load(
        encoder_path: &Path,
        decoder_path: &Path,
        joiner_path: &Path,
        tokens_path: &Path,
        intra_threads: usize,
    ) -> Result<Self, String> {
        let tokens_raw = std::fs::read_to_string(tokens_path)
            .map_err(|e| format!("Failed to read '{}': {e}", tokens_path.display()))?;
        let (tokens, blank_id) = parse_tokens_file(&tokens_raw)?;

        let encoder = build_ort_session(encoder_path, intra_threads)?;
        // Decoder and joiner are tiny (<12 MB); 1 intra thread avoids spin-wait overhead per frame.
        let decoder = build_ort_session(decoder_path, 1)?;
        let joiner = build_ort_session(joiner_path, 1)?;

        let context_size = decoder
            .metadata()
            .ok()
            .and_then(|m| m.custom("context_size").ok().flatten())
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|&n| n >= 1)
            .unwrap_or(DEFAULT_CONTEXT_SIZE);

        let encoder_in_x = encoder
            .inputs
            .first()
            .map(|i| i.name.clone())
            .unwrap_or_else(|| "x".to_string());
        let encoder_in_lens = encoder
            .inputs
            .get(1)
            .map(|i| i.name.clone())
            .unwrap_or_else(|| "x_lens".to_string());
        let encoder_out_name = encoder
            .outputs
            .first()
            .map(|o| o.name.clone())
            .unwrap_or_else(|| "encoder_out".to_string());
        let encoder_out_lens_name = encoder
            .outputs
            .get(1)
            .map(|o| o.name.clone())
            .unwrap_or_else(|| "encoder_out_lens".to_string());

        let decoder_in_y = decoder
            .inputs
            .first()
            .map(|i| i.name.clone())
            .unwrap_or_else(|| "y".to_string());
        let decoder_out_name = decoder
            .outputs
            .first()
            .map(|o| o.name.clone())
            .unwrap_or_else(|| "decoder_out".to_string());

        let joiner_in_enc = joiner
            .inputs
            .first()
            .map(|i| i.name.clone())
            .unwrap_or_else(|| "encoder_out".to_string());
        let joiner_in_dec = joiner
            .inputs
            .get(1)
            .map(|i| i.name.clone())
            .unwrap_or_else(|| "decoder_out".to_string());
        let joiner_out_name = joiner
            .outputs
            .first()
            .map(|o| o.name.clone())
            .unwrap_or_else(|| "logit".to_string());

        Ok(Self {
            encoder,
            decoder,
            joiner,
            fbank: KaldiFbank::new(),
            tokens,
            blank_id,
            context_size,
            encoder_in_x,
            encoder_in_lens,
            encoder_out_name,
            encoder_out_lens_name,
            decoder_in_y,
            decoder_out_name,
            joiner_in_enc,
            joiner_in_dec,
            joiner_out_name,
            intra_threads: intra_threads.max(1),
        })
    }

    pub fn intra_threads(&self) -> usize {
        self.intra_threads
    }

    pub fn summary(&self) -> String {
        format!(
            "tokens={}, blank_id={}, context_size={}, enc_in=({},{}), enc_out=({},{}), dec=({}->{}), join=({},{})->{}",
            self.tokens.len(),
            self.blank_id,
            self.context_size,
            self.encoder_in_x,
            self.encoder_in_lens,
            self.encoder_out_name,
            self.encoder_out_lens_name,
            self.decoder_in_y,
            self.decoder_out_name,
            self.joiner_in_enc,
            self.joiner_in_dec,
            self.joiner_out_name,
        )
    }

    fn run_encoder(&mut self, features: Array2<f32>) -> Result<(Vec<f32>, usize, usize), String> {
        let num_frames = features.nrows();
        let feat_dim = features.ncols();
        let x: Array3<f32> = features
            .into_shape_with_order((1, num_frames, feat_dim))
            .map_err(|e| format!("Failed to reshape fbank tensor: {e}"))?;
        let x_lens: Array1<i64> = Array1::from_vec(vec![num_frames as i64]);

        let x_val = Value::from_array(x)
            .map_err(|e| format!("Failed to create encoder input x: {e}"))?;
        let x_lens_val = Value::from_array(x_lens)
            .map_err(|e| format!("Failed to create encoder input x_lens: {e}"))?;

        let outputs = self
            .encoder
            .run(ort::inputs![
                self.encoder_in_x.as_str() => x_val,
                self.encoder_in_lens.as_str() => x_lens_val,
            ])
            .map_err(|e| format!("ReazonSpeech encoder inference failed: {e}"))?;

        let (enc_shape, enc_data) = outputs
            .get(self.encoder_out_name.as_str())
            .ok_or_else(|| format!("Missing encoder output '{}'", self.encoder_out_name))?
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract encoder_out tensor: {e}"))?;

        if enc_shape.len() != 3 || enc_shape[0] != 1 {
            return Err(format!("Unexpected encoder_out shape: {enc_shape:?}"));
        }
        let max_t = enc_shape[1] as usize;
        let enc_dim = enc_shape[2] as usize;

        let valid_t = outputs
            .get(self.encoder_out_lens_name.as_str())
            .and_then(|v| v.try_extract_tensor::<i64>().ok())
            .and_then(|(_, data)| data.first().copied())
            .map(|n| (n.max(0) as usize).min(max_t))
            .unwrap_or(max_t);

        Ok((enc_data.to_vec(), valid_t, enc_dim))
    }

    fn run_decoder_single(&mut self, context: &[i64]) -> Result<Vec<f32>, String> {
        let y = Array2::from_shape_vec((1, context.len()), context.to_vec())
            .map_err(|e| format!("Failed to shape decoder input y: {e}"))?;
        let y_val = Value::from_array(y)
            .map_err(|e| format!("Failed to create decoder input y: {e}"))?;
        let outputs = self
            .decoder
            .run(ort::inputs![self.decoder_in_y.as_str() => y_val])
            .map_err(|e| format!("ReazonSpeech decoder inference failed: {e}"))?;

        let (_shape, data) = outputs
            .get(self.decoder_out_name.as_str())
            .ok_or_else(|| format!("Missing decoder output '{}'", self.decoder_out_name))?
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract decoder_out tensor: {e}"))?;

        Ok(data.to_vec())
    }

    fn run_joiner_batch(
        &mut self,
        enc_batch: Array2<f32>,
        dec_batch: Array2<f32>,
    ) -> Result<(Vec<f32>, usize), String> {
        let enc_val = Value::from_array(enc_batch)
            .map_err(|e| format!("Failed to create joiner encoder_out: {e}"))?;
        let dec_val = Value::from_array(dec_batch)
            .map_err(|e| format!("Failed to create joiner decoder_out: {e}"))?;

        let outputs = self
            .joiner
            .run(ort::inputs![
                self.joiner_in_enc.as_str() => enc_val,
                self.joiner_in_dec.as_str() => dec_val,
            ])
            .map_err(|e| format!("ReazonSpeech joiner inference failed: {e}"))?;

        let (shape, data) = outputs
            .get(self.joiner_out_name.as_str())
            .ok_or_else(|| format!("Missing joiner output '{}'", self.joiner_out_name))?
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract joiner_out tensor: {e}"))?;

        let vocab_size = *shape.last().ok_or("Empty joiner_out shape")? as usize;
        Ok((data.to_vec(), vocab_size))
    }

    pub fn transcribe(
        &mut self,
        samples: &[f32],
        opts: ReazonDecodeOptions,
    ) -> Result<TranscriptionResult, String> {
        if samples.is_empty() {
            return Ok(TranscriptionResult {
                text: String::new(),
                confidence: None,
            });
        }

        let processed = preprocess_pcm(samples, &opts);
        let features = self.fbank.compute(&processed);
        if features.nrows() == 0 {
            return Ok(TranscriptionResult {
                text: String::new(),
                confidence: None,
            });
        }

        let (enc_data, valid_t, enc_dim) = self.run_encoder(features)?;
        if valid_t == 0 {
            return Ok(TranscriptionResult {
                text: String::new(),
                confidence: None,
            });
        }

        let emitted = match opts.method {
            DecodingMethod::Greedy => {
                self.decode_greedy(&enc_data, valid_t, enc_dim, opts.blank_penalty)?
            }
            DecodingMethod::ModifiedBeamSearch { beam_size } => self.decode_modified_beam_search(
                &enc_data,
                valid_t,
                enc_dim,
                beam_size.max(1),
                opts.blank_penalty,
            )?,
        };

        let mut text = String::new();
        for &(id, _) in &emitted {
            if let Some(tok) = self.tokens.get(id as usize) {
                if !is_special_token(tok) {
                    text.push_str(&tok.replace('▁', " "));
                }
            }
        }
        let text = text.trim().to_string();
        let confidence = if text.is_empty() {
            None
        } else {
            compute_reazon_confidence(&emitted, &self.tokens)
        };

        Ok(TranscriptionResult { text, confidence })
    }

    fn decode_greedy(
        &mut self,
        enc_data: &[f32],
        valid_t: usize,
        enc_dim: usize,
        blank_penalty: f32,
    ) -> Result<Vec<(i64, f32)>, String> {
        let mut context = vec![self.blank_id; self.context_size];
        let mut dec_cache: HashMap<Vec<i64>, Vec<f32>> = HashMap::new();
        let initial_dec = self.run_decoder_single(&context)?;
        let dec_dim = initial_dec.len();
        dec_cache.insert(context.clone(), initial_dec);

        let mut emitted: Vec<(i64, f32)> = Vec::new();

        for t in 0..valid_t {
            let enc_slice = &enc_data[t * enc_dim..(t + 1) * enc_dim];
            let dec_vec = if let Some(cached) = dec_cache.get(&context) {
                cached.clone()
            } else {
                let v = self.run_decoder_single(&context)?;
                dec_cache.insert(context.clone(), v.clone());
                v
            };

            let enc_arr = Array2::from_shape_vec((1, enc_dim), enc_slice.to_vec())
                .map_err(|e| format!("Shape error: {e}"))?;
            let dec_arr = Array2::from_shape_vec((1, dec_dim), dec_vec)
                .map_err(|e| format!("Shape error: {e}"))?;

            let (mut logits, vocab_size) = self.run_joiner_batch(enc_arr, dec_arr)?;
            if blank_penalty != 0.0 && (self.blank_id as usize) < vocab_size {
                logits[self.blank_id as usize] += blank_penalty;
            }
            let log_probs = log_softmax_row(&logits[..vocab_size]);

            let (best_id, best_lp) = log_probs
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.total_cmp(b.1))
                .map(|(i, &lp)| (i as i64, lp))
                .unwrap_or((self.blank_id, 0.0));

            if best_id != self.blank_id {
                emitted.push((best_id, best_lp.exp()));
                context.rotate_left(1);
                *context.last_mut().unwrap() = best_id;
            }
        }

        Ok(emitted)
    }

    fn decode_modified_beam_search(
        &mut self,
        enc_data: &[f32],
        valid_t: usize,
        enc_dim: usize,
        beam_size: usize,
        blank_penalty: f32,
    ) -> Result<Vec<(i64, f32)>, String> {
        let init_context = vec![self.blank_id; self.context_size];
        let mut dec_cache: HashMap<Vec<i64>, Vec<f32>> = HashMap::new();
        let initial_dec = self.run_decoder_single(&init_context)?;
        let dec_dim = initial_dec.len();
        dec_cache.insert(init_context.clone(), initial_dec);

        let mut active = vec![Hypothesis {
            ys: init_context,
            log_prob: 0.0,
            token_probs: Vec::new(),
        }];

        for t in 0..valid_t {
            let batch_size = active.len();
            let enc_slice = &enc_data[t * enc_dim..(t + 1) * enc_dim];

            let mut enc_flat = Vec::with_capacity(batch_size * enc_dim);
            let mut dec_flat = Vec::with_capacity(batch_size * dec_dim);

            for hyp in &active {
                let ctx = &hyp.ys[hyp.ys.len() - self.context_size..];
                let dec_vec = if let Some(cached) = dec_cache.get(ctx) {
                    cached
                } else {
                    let v = self.run_decoder_single(ctx)?;
                    dec_cache.entry(ctx.to_vec()).or_insert(v)
                };
                enc_flat.extend_from_slice(enc_slice);
                dec_flat.extend_from_slice(dec_vec);
            }

            let enc_arr = Array2::from_shape_vec((batch_size, enc_dim), enc_flat)
                .map_err(|e| format!("Shape error: {e}"))?;
            let dec_arr = Array2::from_shape_vec((batch_size, dec_dim), dec_flat)
                .map_err(|e| format!("Shape error: {e}"))?;

            let (logits_all, vocab_size) = self.run_joiner_batch(enc_arr, dec_arr)?;

            // Collect top-k candidates across the beam and merge identical token sequences.
            let mut merged: HashMap<Vec<i64>, Hypothesis> = HashMap::new();

            for (b, hyp) in active.iter().enumerate() {
                let row_logits = &logits_all[b * vocab_size..(b + 1) * vocab_size];
                let mut log_probs = log_softmax_row(row_logits);
                if blank_penalty != 0.0 && (self.blank_id as usize) < vocab_size {
                    log_probs[self.blank_id as usize] += blank_penalty;
                }

                // Find top `beam_size` token indices for this hypothesis.
                let mut top: Vec<(usize, f32)> = Vec::with_capacity(beam_size + 1);
                for (tok_id, &lp) in log_probs.iter().enumerate() {
                    if top.len() < beam_size || lp > top.last().unwrap().1 {
                        let pos = top
                            .iter()
                            .position(|&(_, v)| lp > v)
                            .unwrap_or(top.len());
                        top.insert(pos, (tok_id, lp));
                        if top.len() > beam_size {
                            top.pop();
                        }
                    }
                }

                for (tok_id_usize, lp) in top {
                    let tok_id = tok_id_usize as i64;
                    let cand_log_prob = hyp.log_prob + lp as f64;
                    let mut next_ys = hyp.ys.clone();
                    let mut next_probs = hyp.token_probs.clone();
                    if tok_id != self.blank_id {
                        next_ys.push(tok_id);
                        next_probs.push((tok_id, lp.exp()));
                    }

                    if let Some(existing) = merged.get_mut(&next_ys) {
                        let keep_new_probs = cand_log_prob > existing.log_prob;
                        existing.log_prob = log_add_exp(existing.log_prob, cand_log_prob);
                        if keep_new_probs {
                            existing.token_probs = next_probs;
                        }
                    } else {
                        merged.insert(
                            next_ys.clone(),
                            Hypothesis {
                                ys: next_ys,
                                log_prob: cand_log_prob,
                                token_probs: next_probs,
                            },
                        );
                    }
                }
            }

            let mut next_active: Vec<Hypothesis> = merged.into_values().collect();
            next_active.sort_by(|a, b| b.log_prob.total_cmp(&a.log_prob));
            next_active.truncate(beam_size);
            active = next_active;
        }

        let best = active
            .into_iter()
            .max_by(|a, b| a.log_prob.total_cmp(&b.log_prob))
            .map(|h| h.token_probs)
            .unwrap_or_default();

        Ok(best)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reflect_index_stays_within_bounds() {
        assert_eq!(reflect_index(-1, 5), 0);
        assert_eq!(reflect_index(-2, 5), 1);
        assert_eq!(reflect_index(0, 5), 0);
        assert_eq!(reflect_index(4, 5), 4);
        assert_eq!(reflect_index(5, 5), 4);
        assert_eq!(reflect_index(6, 5), 3);
        assert_eq!(reflect_index(-10, 1), 0);
    }

    #[test]
    fn fbank_produces_expected_frame_count_and_finite_values() {
        let fbank = KaldiFbank::new();
        // 1.0 second of 440 Hz sine wave at 16 kHz -> 100 frames x 80 mel bins
        let pcm: Vec<f32> = (0..16_000)
            .map(|i| (2.0 * std::f32::consts::PI * 440.0 * i as f32 / 16_000.0).sin() * 0.25)
            .collect();
        let feats = fbank.compute(&pcm);
        assert_eq!(feats.nrows(), 100);
        assert_eq!(feats.ncols(), 80);
        assert!(feats.iter().all(|v| v.is_finite()));
    }

    #[test]
    fn parse_tokens_reads_ids_and_blank() {
        let raw = "<blk>\t0\nあ\t1\nい\t2\n<unk>\t3\n";
        let (tokens, blank_id) = parse_tokens_file(raw).expect("parse tokens");
        assert_eq!(blank_id, 0);
        assert_eq!(tokens.len(), 4);
        assert_eq!(tokens[1], "あ");
        assert_eq!(tokens[2], "い");
    }

    #[test]
    fn reazon_confidence_flags_low_prob_characters() {
        let tokens = vec![
            "<blk>".to_string(),
            "今".to_string(),
            "日".to_string(),
            "は".to_string(),
        ];
        let conf = compute_reazon_confidence(&[(1, 0.92), (2, 0.28), (3, 0.88)], &tokens)
            .expect("confidence");
        assert!(conf.low_confidence);
        assert!((conf.min_token_prob - 0.28).abs() < 1e-4);
        assert_eq!(conf.low_confidence_spans.len(), 1);
        assert_eq!(conf.low_confidence_spans[0].text, "日");
    }
}
