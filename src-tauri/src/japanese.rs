use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use flate2::read::GzDecoder;
use lindera::dictionary::load_dictionary;
use lindera::mode::Mode;
use lindera::segmenter::Segmenter;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const JMDICT_RESOURCE_REL_PATH: &str = "resources/jmdict-eng-common.json.gz";
const KANJIUM_RESOURCE_REL_PATH: &str = "resources/kanjium-accents.tsv.gz";
const DEFAULT_LOOKUP_LIMIT: usize = 10;
const MAX_LOOKUP_LIMIT: usize = 50;

pub const EDRDG_ATTRIBUTION: &str =
    "Dictionary data derived from JMdict (Electronic Dictionary Research and Development Group, EDRDG) via jmdict-simplified, licensed under CC BY-SA 4.0.";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RubySegment {
    pub text: String,
    pub reading: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct JapaneseToken {
    pub surface: String,
    pub base_form: String,
    pub reading: Option<String>,
    pub pos: String,
    pub pos_detail: String,
    pub is_japanese: bool,
    pub byte_start: usize,
    pub byte_end: usize,
    pub ruby_segments: Vec<RubySegment>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct JapaneseAnalysis {
    pub text: String,
    pub hiragana: String,
    pub tokens: Vec<JapaneseToken>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DictionaryExample {
    pub japanese: String,
    pub translation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DictionarySense {
    pub pos: Vec<String>,
    pub glosses: Vec<String>,
    pub misc: Vec<String>,
    #[serde(default)]
    pub examples: Vec<DictionaryExample>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PitchAccentInfo {
    pub reading: String,
    pub accents: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SentencePitchToken {
    pub surface: String,
    pub base_form: String,
    pub reading: Option<String>,
    pub pos: String,
    pub is_japanese: bool,
    pub accents: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DictionaryEntry {
    pub id: String,
    pub kanji: Vec<String>,
    pub readings: Vec<String>,
    pub common: bool,
    pub senses: Vec<DictionarySense>,
    pub source: String,
    #[serde(default)]
    pub pitch_accents: Vec<PitchAccentInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DictionaryMetadata {
    pub source_id: String,
    pub display_name: String,
    pub version: String,
    pub dict_date: String,
    pub entry_count: usize,
    pub license: String,
    pub attribution: String,
}

/// Pluggable dictionary backend abstraction so Tama can switch between
/// `jmdict-eng-common`, full JMdict, or Jitendex without changing UI callers.
pub trait DictionaryBackend: Send + Sync {
    fn metadata(&self) -> DictionaryMetadata;
    fn lookup(
        &self,
        query: &str,
        reading_hint: Option<&str>,
        limit: usize,
    ) -> Result<Vec<DictionaryEntry>, String>;
}

// ── Character & Kana Helpers ────────────────────────────────────────────────

fn is_kanji(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3005..=0x3007
    )
}

fn is_hiragana(c: char) -> bool {
    matches!(c as u32, 0x3040..=0x309F)
}

fn is_katakana(c: char) -> bool {
    matches!(c as u32, 0x30A0..=0x30FF)
}

fn is_kana(c: char) -> bool {
    is_hiragana(c) || is_katakana(c)
}

pub fn contains_kanji(s: &str) -> bool {
    s.chars().any(is_kanji)
}

pub fn contains_japanese_script(s: &str) -> bool {
    s.chars().any(|c| is_kanji(c) || is_kana(c))
}

pub fn katakana_to_hiragana(s: &str) -> String {
    s.chars()
        .map(|c| {
            let code = c as u32;
            if (0x30A1..=0x30F6).contains(&code) {
                char::from_u32(code - 0x60).unwrap_or(c)
            } else {
                c
            }
        })
        .collect()
}

/// Aligns a kanji-bearing token surface with its hiragana reading so okurigana
/// and surrounding kana do not receive redundant furigana (e.g. `食べ` + `たべ`
/// -> `食(た)` + `べ`; `申し込み` + `もうしこみ` -> `申(もう)` + `し` + `込(こ)` + `み`).
pub fn build_ruby_segments(surface: &str, reading_hiragana: Option<&str>) -> Vec<RubySegment> {
    if surface.is_empty() {
        return Vec::new();
    }

    let Some(reading) = reading_hiragana.map(str::trim).filter(|r| !r.is_empty()) else {
        return vec![RubySegment {
            text: surface.to_string(),
            reading: None,
        }];
    };

    if !contains_kanji(surface) {
        return vec![RubySegment {
            text: surface.to_string(),
            reading: None,
        }];
    }

    let surf_chars: Vec<char> = surface.chars().collect();
    let surf_hira: Vec<char> = katakana_to_hiragana(surface).chars().collect();
    let read_chars: Vec<char> = katakana_to_hiragana(reading).chars().collect();

    // Trim matching leading kana
    let mut prefix_len = 0usize;
    while prefix_len < surf_chars.len()
        && prefix_len < read_chars.len()
        && !is_kanji(surf_chars[prefix_len])
        && surf_hira[prefix_len] == read_chars[prefix_len]
    {
        prefix_len += 1;
    }

    // Trim matching trailing kana
    let mut suffix_len = 0usize;
    while suffix_len < (surf_chars.len() - prefix_len)
        && suffix_len < (read_chars.len() - prefix_len)
    {
        let s_idx = surf_chars.len() - 1 - suffix_len;
        let r_idx = read_chars.len() - 1 - suffix_len;
        if !is_kanji(surf_chars[s_idx]) && surf_hira[s_idx] == read_chars[r_idx] {
            suffix_len += 1;
        } else {
            break;
        }
    }

    let mut segments = Vec::new();
    if prefix_len > 0 {
        segments.push(RubySegment {
            text: surf_chars[..prefix_len].iter().collect(),
            reading: None,
        });
    }

    let mid_surf = &surf_chars[prefix_len..surf_chars.len() - suffix_len];
    let mid_read = &read_chars[prefix_len..read_chars.len() - suffix_len];

    if !mid_surf.is_empty() {
        align_middle_ruby(mid_surf, mid_read, &mut segments);
    }

    if suffix_len > 0 {
        segments.push(RubySegment {
            text: surf_chars[surf_chars.len() - suffix_len..].iter().collect(),
            reading: None,
        });
    }

    segments
}

fn align_middle_ruby(mid_surf: &[char], mid_read: &[char], out: &mut Vec<RubySegment>) {
    // Split middle into alternating runs of kanji vs non-kanji
    let mut runs: Vec<(bool, String)> = Vec::new();
    for &c in mid_surf {
        let k = is_kanji(c);
        if let Some(last) = runs.last_mut() {
            if last.0 == k {
                last.1.push(c);
                continue;
            }
        }
        runs.push((k, c.to_string()));
    }

    if runs.len() == 1 {
        let text: String = mid_surf.iter().collect();
        let reading: String = mid_read.iter().collect();
        out.push(RubySegment {
            text,
            reading: if reading.is_empty() { None } else { Some(reading) },
        });
        return;
    }

    // Attempt clean anchor alignment on internal kana runs (e.g. 取り消す -> 取|り|消|す).
    // If any anchor cannot be matched cleanly without empty kanji readings, fall back to
    // annotating the whole middle span.
    let mut tentative = Vec::new();
    let mut r_pos = 0usize;
    let mut ok = true;

    let mut idx = 0usize;
    while idx < runs.len() {
        let (is_k, ref text) = runs[idx];
        if !is_k {
            let anchor: Vec<char> = katakana_to_hiragana(text).chars().collect();
            if r_pos + anchor.len() <= mid_read.len()
                && mid_read[r_pos..r_pos + anchor.len()] == anchor[..]
            {
                tentative.push(RubySegment {
                    text: text.clone(),
                    reading: None,
                });
                r_pos += anchor.len();
                idx += 1;
                continue;
            }
            ok = false;
            break;
        }

        // Kanji run: check if followed by a kana anchor
        if let Some((false, next_kana)) = runs.get(idx + 1) {
            let anchor: Vec<char> = katakana_to_hiragana(next_kana).chars().collect();
            // Find earliest anchor occurrence leaving >= 1 kana char for this kanji run
            let search_start = r_pos + 1;
            let mut found = None;
            if search_start + anchor.len() <= mid_read.len() {
                for pos in search_start..=mid_read.len() - anchor.len() {
                    if mid_read[pos..pos + anchor.len()] == anchor[..] {
                        found = Some(pos);
                        break;
                    }
                }
            }
            if let Some(anchor_pos) = found {
                let k_read: String = mid_read[r_pos..anchor_pos].iter().collect();
                tentative.push(RubySegment {
                    text: text.clone(),
                    reading: Some(k_read),
                });
                tentative.push(RubySegment {
                    text: next_kana.clone(),
                    reading: None,
                });
                r_pos = anchor_pos + anchor.len();
                idx += 2;
                continue;
            }
            ok = false;
            break;
        } else {
            // Trailing kanji run consumes the remainder of mid_read
            let k_read: String = mid_read[r_pos..].iter().collect();
            if k_read.is_empty() {
                ok = false;
                break;
            }
            tentative.push(RubySegment {
                text: text.clone(),
                reading: Some(k_read),
            });
            r_pos = mid_read.len();
            idx += 1;
        }
    }

    if ok && r_pos == mid_read.len() {
        out.extend(tentative);
    } else {
        let text: String = mid_surf.iter().collect();
        let reading: String = mid_read.iter().collect();
        out.push(RubySegment {
            text,
            reading: if reading.is_empty() { None } else { Some(reading) },
        });
    }
}

// ── Lindera IPADIC Morphological Analyzer ───────────────────────────────────

static LINDERA_SEGMENTER: OnceLock<Result<Segmenter, String>> = OnceLock::new();

fn get_segmenter() -> Result<&'static Segmenter, String> {
    let result = LINDERA_SEGMENTER.get_or_init(|| {
        let dictionary = load_dictionary("embedded://ipadic")
            .map_err(|e| format!("Failed to load embedded IPADIC dictionary: {e}"))?;
        Ok(Segmenter::new(Mode::Normal, dictionary, None))
    });

    match result {
        Ok(seg) => Ok(seg),
        Err(msg) => Err(msg.clone()),
    }
}

/// Irregular Japanese counter/date expressions that IPADIC splits into compositional
/// readings (e.g. `一`+`人` -> `いちにん`, `二`+`日` -> `ににち`, `二`+`十`+`歳` -> `にじゅっさい`).
/// Matched longest-first (up to 3 adjacent tokens) only when NOT preceded by another numeral
/// so compound numbers like `十一人` (`じゅういちにん`) or `二十二日` (`にじゅうににち`) stay intact.
const IRREGULAR_COUNTER_DATE_EXCEPTIONS: &[(&str, &str)] = &[
    ("二十歳", "はたち"),
    ("二十日", "はつか"),
    ("一人", "ひとり"),
    ("二人", "ふたり"),
    ("二日", "ふつか"),
    ("三日", "みっか"),
    ("四日", "よっか"),
    ("五日", "いつか"),
    ("六日", "むいか"),
    ("七日", "なのか"),
    ("八日", "ようか"),
    ("九日", "ここのか"),
    ("十日", "とおか"),
];

fn is_numeric_token(token: &JapaneseToken) -> bool {
    if token.pos_detail == "数" {
        return true;
    }
    token.surface.chars().last().is_some_and(|c| {
        c.is_ascii_digit()
            || matches!(
                c,
                '０'..='９'
                    | '〇'
                    | '零'
                    | '一'
                    | '二'
                    | '三'
                    | '四'
                    | '五'
                    | '六'
                    | '七'
                    | '八'
                    | '九'
                    | '十'
                    | '百'
                    | '千'
                    | '万'
                    | '億'
                    | '兆'
            )
    })
}

fn lookup_counter_date_exception(surface: &str) -> Option<&'static str> {
    IRREGULAR_COUNTER_DATE_EXCEPTIONS
        .iter()
        .find_map(|&(pat, reading)| (pat == surface).then_some(reading))
}

fn apply_reading_exceptions(tokens: Vec<JapaneseToken>) -> Vec<JapaneseToken> {
    let mut out: Vec<JapaneseToken> = Vec::with_capacity(tokens.len());
    let mut i = 0usize;

    while i < tokens.len() {
        let preceded_by_number = out.last().is_some_and(is_numeric_token);

        // Try longest-first multi-token counter/date match (3 -> 2 -> 1 tokens) when not after a numeral
        let mut matched: Option<(usize, String, &'static str)> = None;
        if !preceded_by_number {
            let max_span = (tokens.len() - i).min(3);
            for span in (1..=max_span).rev() {
                let slice = &tokens[i..i + span];
                // Ensure contiguous byte span (no skipped whitespace)
                let contiguous = slice
                    .windows(2)
                    .all(|w| w[0].byte_end == w[1].byte_start);
                if !contiguous {
                    continue;
                }
                let combined: String = slice.iter().map(|t| t.surface.as_str()).collect();
                if let Some(reading) = lookup_counter_date_exception(&combined) {
                    matched = Some((span, combined, reading));
                    break;
                }
            }
        }

        if let Some((span, surface, reading)) = matched {
            let first = &tokens[i];
            let last = &tokens[i + span - 1];
            let ruby_segments = build_ruby_segments(&surface, Some(reading));
            out.push(JapaneseToken {
                base_form: surface.clone(),
                surface,
                reading: Some(reading.to_string()),
                pos: "名詞".to_string(),
                pos_detail: first.pos_detail.clone(),
                is_japanese: true,
                byte_start: first.byte_start,
                byte_end: last.byte_end,
                ruby_segments,
            });
            i += span;
            continue;
        }

        let mut token = tokens[i].clone();
        // Normalize IPADIC's default `にっぽん` reading of `日本` / `日本人` to everyday `にほん` / `にほんじん`.
        if token.surface == "日本" && token.reading.as_deref() == Some("にっぽん") {
            token.reading = Some("にほん".to_string());
            token.ruby_segments = build_ruby_segments(&token.surface, token.reading.as_deref());
        } else if token.surface == "日本人" && token.reading.as_deref() == Some("にっぽんじん") {
            token.reading = Some("にほんじん".to_string());
            token.ruby_segments = build_ruby_segments(&token.surface, token.reading.as_deref());
        }
        out.push(token);
        i += 1;
    }

    out
}

pub fn analyze_japanese(text: &str) -> Result<JapaneseAnalysis, String> {
    if text.is_empty() {
        return Ok(JapaneseAnalysis {
            text: String::new(),
            hiragana: String::new(),
            tokens: Vec::new(),
        });
    }

    let segmenter = get_segmenter()?;
    let mut raw_tokens = segmenter
        .segment(Cow::Borrowed(text))
        .map_err(|e| format!("Morphological analysis failed: {e}"))?;

    let mut initial_tokens = Vec::with_capacity(raw_tokens.len());

    for raw in raw_tokens.iter_mut() {
        let surface = raw.surface.as_ref().to_string();
        let byte_start = raw.byte_start;
        let byte_end = raw.byte_end;
        let details = raw.details();

        let pos = details
            .first()
            .copied()
            .filter(|s| !s.is_empty() && *s != "*")
            .unwrap_or("UNKNOWN")
            .to_string();
        let pos_detail = details
            .get(1)
            .copied()
            .filter(|s| !s.is_empty() && *s != "*")
            .unwrap_or("")
            .to_string();
        let base_form = details
            .get(6)
            .copied()
            .filter(|s| !s.is_empty() && *s != "*")
            .unwrap_or(surface.as_str())
            .to_string();

        let is_japanese = contains_japanese_script(&surface);
        let reading = if !is_japanese {
            // Crucial invariant: never fabricate furigana/kana readings for Latin letters,
            // digits (e.g. "N5"), punctuation, or symbols.
            None
        } else {
            let ipadic_reading = details
                .get(7)
                .copied()
                .filter(|s| !s.is_empty() && *s != "*");
            match ipadic_reading {
                Some(r) => Some(katakana_to_hiragana(r)),
                None if !contains_kanji(&surface) => Some(katakana_to_hiragana(&surface)),
                None => None,
            }
        };

        let ruby_segments = build_ruby_segments(&surface, reading.as_deref());

        initial_tokens.push(JapaneseToken {
            surface,
            base_form,
            reading,
            pos,
            pos_detail,
            is_japanese,
            byte_start,
            byte_end,
            ruby_segments,
        });
    }

    let tokens = apply_reading_exceptions(initial_tokens);
    let mut hiragana = String::with_capacity(text.len());
    for token in &tokens {
        if let Some(ref r) = token.reading {
            hiragana.push_str(r);
        } else {
            hiragana.push_str(&token.surface);
        }
    }

    Ok(JapaneseAnalysis {
        text: text.to_string(),
        hiragana,
        tokens,
    })
}

pub fn to_hiragana(text: &str) -> Result<String, String> {
    Ok(analyze_japanese(text)?.hiragana)
}

// ── JMdict-eng-common Dictionary Backend ────────────────────────────────────

#[derive(Debug, Deserialize)]
struct CompactJmdictSense {
    #[serde(default)]
    p: Vec<String>,
    #[serde(default)]
    g: Vec<String>,
    #[serde(default)]
    m: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct CompactJmdictWord {
    i: String,
    #[serde(default)]
    k: Vec<String>,
    #[serde(default)]
    r: Vec<String>,
    #[serde(default)]
    c: bool,
    #[serde(default)]
    s: Vec<CompactJmdictSense>,
}

#[derive(Debug, Deserialize)]
struct CompactJmdictFile {
    source: String,
    version: String,
    #[serde(rename = "dictDate")]
    dict_date: String,
    words: Vec<CompactJmdictWord>,
}

pub struct JmdictCommonBackend {
    meta: DictionaryMetadata,
    entries: Vec<DictionaryEntry>,
    kanji_index: HashMap<String, Vec<usize>>,
    reading_index: HashMap<String, Vec<usize>>,
}

impl JmdictCommonBackend {
    pub fn load_from_gz_path(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| {
            format!(
                "Failed to open JMdict resource at {}: {e}",
                path.display()
            )
        })?;
        let decoder = GzDecoder::new(BufReader::new(file));
        let parsed: CompactJmdictFile = serde_json::from_reader(decoder).map_err(|e| {
            format!(
                "Failed to parse JMdict resource at {}: {e}",
                path.display()
            )
        })?;

        let mut entries = Vec::with_capacity(parsed.words.len());
        let mut kanji_index: HashMap<String, Vec<usize>> = HashMap::new();
        let mut reading_index: HashMap<String, Vec<usize>> = HashMap::new();

        for word in parsed.words {
            let idx = entries.len();
            for k in &word.k {
                kanji_index.entry(k.clone()).or_default().push(idx);
            }
            for r in &word.r {
                let norm = katakana_to_hiragana(r);
                let bucket = reading_index.entry(norm).or_default();
                if !bucket.contains(&idx) {
                    bucket.push(idx);
                }
            }
            entries.push(DictionaryEntry {
                id: word.i,
                kanji: word.k,
                readings: word.r,
                common: word.c,
                senses: word
                    .s
                    .into_iter()
                    .map(|s| DictionarySense {
                        pos: s.p,
                        glosses: s.g,
                        misc: s.m,
                        examples: Vec::new(),
                    })
                    .collect(),
                source: parsed.source.clone(),
                pitch_accents: Vec::new(),
            });
        }

        let meta = DictionaryMetadata {
            source_id: parsed.source,
            display_name: "JMdict Common (English)".to_string(),
            version: parsed.version,
            dict_date: parsed.dict_date,
            entry_count: entries.len(),
            license: "CC BY-SA 4.0".to_string(),
            attribution: EDRDG_ATTRIBUTION.to_string(),
        };

        Ok(Self {
            meta,
            entries,
            kanji_index,
            reading_index,
        })
    }

    fn collect_exact_matches(&self, term: &str) -> Vec<usize> {
        let mut indices = Vec::new();
        let mut seen = HashSet::new();

        if let Some(list) = self.kanji_index.get(term) {
            for &idx in list {
                if seen.insert(idx) {
                    indices.push(idx);
                }
            }
        }

        let hira = katakana_to_hiragana(term);
        if let Some(list) = self.reading_index.get(&hira) {
            for &idx in list {
                if seen.insert(idx) {
                    indices.push(idx);
                }
            }
        }

        indices
    }
}

impl DictionaryBackend for JmdictCommonBackend {
    fn metadata(&self) -> DictionaryMetadata {
        self.meta.clone()
    }

    fn lookup(
        &self,
        query: &str,
        reading_hint: Option<&str>,
        limit: usize,
    ) -> Result<Vec<DictionaryEntry>, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(Vec::new());
        }

        let cap = limit.clamp(1, MAX_LOOKUP_LIMIT);
        let norm_hint = reading_hint
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(katakana_to_hiragana);

        let mut candidate_indices: Vec<(usize, u8)> = Vec::new();
        let mut seen = HashSet::new();

        // Priority tier 0: exact surface match
        for idx in self.collect_exact_matches(trimmed) {
            if seen.insert(idx) {
                candidate_indices.push((idx, 0));
            }
        }

        // Priority tier 1: morphological base_form / lemma fallback (e.g. 食べました -> 食べる)
        if candidate_indices.is_empty() {
            if let Ok(analysis) = analyze_japanese(trimmed) {
                for token in analysis.tokens {
                    if !token.is_japanese {
                        continue;
                    }
                    if matches!(token.pos.as_str(), "助詞" | "助動詞" | "記号") {
                        continue;
                    }
                    for candidate_term in [&token.base_form, &token.surface] {
                        for idx in self.collect_exact_matches(candidate_term) {
                            if seen.insert(idx) {
                                candidate_indices.push((idx, 1));
                            }
                        }
                    }
                }
            }
        }

        // Rank by: (1) tier (exact before lemma), (2) reading hint match,
        // (3) primary headword match, (4) common flag, (5) original index order.
        let trimmed_hira = katakana_to_hiragana(trimmed);
        candidate_indices.sort_by_key(|&(idx, tier)| {
            let entry = &self.entries[idx];
            let hint_miss = match &norm_hint {
                Some(hint) => !entry
                    .readings
                    .iter()
                    .any(|r| katakana_to_hiragana(r) == *hint),
                None => false,
            };
            let primary_headword_miss = !(entry.kanji.first().map(String::as_str) == Some(trimmed)
                || entry
                    .readings
                    .first()
                    .map(|r| katakana_to_hiragana(r) == trimmed_hira)
                    .unwrap_or(false));
            (tier, hint_miss, primary_headword_miss, !entry.common, idx)
        });

        Ok(candidate_indices
            .into_iter()
            .take(cap)
            .map(|(idx, _)| self.entries[idx].clone())
            .collect())
    }
}

// ── Kanjium Pitch Accent Index ──────────────────────────────────────────────

/// Parses Kanjium's accent field such as `"0"`, `"0,2"`, `"(副)0,(名)3"`,
/// or `"(名)2,(代)2,0"` into deduplicated downstep mora numbers in order.
pub fn parse_kanjium_accent_list(raw: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for part in raw.split(',') {
        let mut s = part.trim();
        while s.starts_with('(') {
            if let Some(end) = s.find(')') {
                s = s[end + 1..].trim();
            } else {
                break;
            }
        }
        while s.starts_with('（') {
            if let Some(end) = s.find('）') {
                s = s[end + '）'.len_utf8()..].trim();
            } else {
                break;
            }
        }
        if let Ok(num) = s.parse::<u8>() {
            if !out.contains(&num) {
                out.push(num);
            }
        }
    }
    out
}

pub struct KanjiumPitchIndex {
    /// Exact `(surface, hiragana_reading)` -> downstep positions
    by_surface_and_reading: HashMap<(String, String), Vec<u8>>,
    /// Kana-only entries (`reading` column empty in Kanjium) keyed by hiragana reading
    by_kana_only_reading: HashMap<String, Vec<u8>>,
    entry_count: usize,
}

impl KanjiumPitchIndex {
    pub fn load_from_gz_path(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| {
            format!(
                "Failed to open Kanjium pitch accent file '{}': {e}",
                path.display()
            )
        })?;
        let decoder = GzDecoder::new(BufReader::new(file));
        let reader = BufReader::new(decoder);

        let mut by_surface_and_reading: HashMap<(String, String), Vec<u8>> = HashMap::new();
        let mut by_kana_only_reading: HashMap<String, Vec<u8>> = HashMap::new();
        let mut entry_count: usize = 0;

        for line_res in reader.lines() {
            let line = line_res.map_err(|e| format!("Failed to read Kanjium TSV line: {e}"))?;
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                continue;
            }
            let mut cols = line.split('\t');
            let Some(surface) = cols.next() else {
                continue;
            };
            let Some(reading_col) = cols.next() else {
                continue;
            };
            let Some(accents_col) = cols.next() else {
                continue;
            };

            let accents = parse_kanjium_accent_list(accents_col);
            if accents.is_empty() {
                continue;
            }

            let surface = surface.trim();
            let reading_raw = reading_col.trim();
            if surface.is_empty() {
                continue;
            }

            entry_count += 1;

            let reading_hira = if reading_raw.is_empty() {
                katakana_to_hiragana(surface)
            } else {
                katakana_to_hiragana(reading_raw)
            };

            let entry_vec = by_surface_and_reading
                .entry((surface.to_string(), reading_hira.clone()))
                .or_default();
            for &acc in &accents {
                if !entry_vec.contains(&acc) {
                    entry_vec.push(acc);
                }
            }

            if reading_raw.is_empty() {
                let kana_vec = by_kana_only_reading.entry(reading_hira).or_default();
                for &acc in &accents {
                    if !kana_vec.contains(&acc) {
                        kana_vec.push(acc);
                    }
                }
            }
        }

        Ok(Self {
            by_surface_and_reading,
            by_kana_only_reading,
            entry_count,
        })
    }

    pub fn entry_count(&self) -> usize {
        self.entry_count
    }

    pub fn lookup(&self, surface: &str, reading_hiragana: &str) -> Vec<u8> {
        let surface = surface.trim();
        let reading_hira = katakana_to_hiragana(reading_hiragana.trim());
        if reading_hira.is_empty() {
            return Vec::new();
        }
        if !surface.is_empty() {
            if let Some(accents) = self
                .by_surface_and_reading
                .get(&(surface.to_string(), reading_hira.clone()))
            {
                return accents.clone();
            }
        }
        if !contains_kanji(surface) {
            if let Some(accents) = self.by_kana_only_reading.get(&reading_hira) {
                return accents.clone();
            }
        }
        Vec::new()
    }

    pub fn enrich_entry(&self, entry: &mut DictionaryEntry) {
        let mut results: Vec<PitchAccentInfo> = Vec::new();
        let mut seen_readings: HashSet<String> = HashSet::new();

        for reading in &entry.readings {
            let norm_reading = katakana_to_hiragana(reading);
            if norm_reading.is_empty() || !seen_readings.insert(norm_reading.clone()) {
                continue;
            }
            let mut merged: Vec<u8> = Vec::new();
            for kanji in &entry.kanji {
                for acc in self.lookup(kanji, &norm_reading) {
                    if !merged.contains(&acc) {
                        merged.push(acc);
                    }
                }
            }
            if merged.is_empty() {
                for acc in self.lookup(reading, &norm_reading) {
                    if !merged.contains(&acc) {
                        merged.push(acc);
                    }
                }
            }
            if !merged.is_empty() {
                results.push(PitchAccentInfo {
                    reading: reading.clone(),
                    accents: merged,
                });
            }
        }

        entry.pitch_accents = results;
    }

    fn token_reading_hira(tok: &JapaneseToken) -> String {
        tok.reading
            .as_deref()
            .map(katakana_to_hiragana)
            .filter(|r| !r.is_empty())
            .unwrap_or_else(|| katakana_to_hiragana(&tok.surface))
    }

    fn is_non_content_pos(tok: &JapaneseToken) -> bool {
        matches!(
            tok.pos.as_str(),
            "記号" | "補助記号" | "助詞" | "助動詞" | "接続詞" | "接頭詞"
        ) || matches!(tok.pos_detail.as_str(), "非自立" | "接尾")
    }

    fn is_compound_part(tok: &JapaneseToken) -> bool {
        tok.is_japanese
            && tok.surface == tok.base_form
            && matches!(tok.pos.as_str(), "名詞" | "接頭詞")
    }

    pub fn annotate_sentence(&self, text: &str) -> Result<Vec<SentencePitchToken>, String> {
        let analysis = analyze_japanese(text)?;
        let raw_tokens = analysis.tokens;
        let mut tokens = Vec::with_capacity(raw_tokens.len());

        let mut i = 0;
        while i < raw_tokens.len() {
            // 1. Greedy longest-match compound lookup in Kanjium (2..=4 adjacent
            //    uninflected 名詞/接頭詞 tokens), requiring exact surface + reading match.
            //    This merges splits such as アイス+コーヒー, 朝+ごはん, 何+時, and お+電話
            //    without hardcoding individual words.
            if Self::is_compound_part(&raw_tokens[i]) {
                let max_span = (raw_tokens.len() - i).min(4);
                let mut matched_span: Option<(usize, String, String, Vec<u8>)> = None;

                for span in (2..=max_span).rev() {
                    let slice = &raw_tokens[i..i + span];
                    if !slice.iter().all(Self::is_compound_part) {
                        continue;
                    }
                    if slice[0].pos_detail == "接尾" || slice[span - 1].pos == "接頭詞" {
                        continue;
                    }
                    let mut merged_surface = String::new();
                    let mut merged_reading = String::new();
                    for tok in slice {
                        merged_surface.push_str(&tok.surface);
                        merged_reading.push_str(&Self::token_reading_hira(tok));
                    }
                    let accents = self.lookup(&merged_surface, &merged_reading);
                    if !accents.is_empty() {
                        matched_span = Some((span, merged_surface, merged_reading, accents));
                        break;
                    }
                }

                if let Some((span, merged_surface, merged_reading, accents)) = matched_span {
                    let last = &raw_tokens[i + span - 1];
                    tokens.push(SentencePitchToken {
                        surface: merged_surface.clone(),
                        base_form: merged_surface,
                        reading: Some(merged_reading),
                        pos: last.pos.clone(),
                        is_japanese: true,
                        accents,
                    });
                    i += span;
                    continue;
                }
            }

            // 2. Unmerged single token: skip non-content POS (including 接頭詞),
            //    dependent forms (非自立, e.g. 後 in 仕事の後で where IPADIC reads のち),
            //    standalone suffixes (接尾), and conjugated/inflected forms.
            //    Also skip a 名詞 immediately following an unmerged 接頭詞 (e.g. お+水)
            //    and a 数 token immediately before an unmerged 接尾 counter so bare
            //    fragments never masquerade as compound pitch accents.
            let tok = &raw_tokens[i];
            let preceded_by_unmerged_prefix =
                i > 0 && raw_tokens[i - 1].pos == "接頭詞" && tok.pos == "名詞";
            let followed_by_unmerged_suffix = i + 1 < raw_tokens.len()
                && raw_tokens[i + 1].pos_detail == "接尾"
                && tok.pos_detail == "数";
            let is_uninflected_exact_match = tok.surface == tok.base_form;
            let accents = if tok.is_japanese
                && !Self::is_non_content_pos(tok)
                && !preceded_by_unmerged_prefix
                && !followed_by_unmerged_suffix
                && is_uninflected_exact_match
            {
                let reading_hira = Self::token_reading_hira(tok);
                self.lookup(&tok.surface, &reading_hira)
            } else {
                Vec::new()
            };

            tokens.push(SentencePitchToken {
                surface: tok.surface.clone(),
                base_form: tok.base_form.clone(),
                reading: tok.reading.clone(),
                pos: tok.pos.clone(),
                is_japanese: tok.is_japanese,
                accents,
            });
            i += 1;
        }

        Ok(tokens)
    }
}

// ── Resource Resolution & Singleton Registry ────────────────────────────────

fn bundled_resource_candidates(
    primary: &Path,
    rel_path: &str,
    current_exe: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = vec![primary.to_path_buf()];

    if let Some(exe_dir) = current_exe.and_then(|exe| exe.parent()) {
        candidates.push(exe_dir.join(rel_path));
        candidates.push(exe_dir.join("build").join(rel_path));

        // Walk up to 4 ancestors from exe_dir (covers `src-tauri/target/<profile>/`
        // and `src-tauri/target/<triple>/<profile>/`) without hardcoding dev paths.
        for ancestor in exe_dir.ancestors().skip(1).take(4) {
            candidates.push(ancestor.join(rel_path));
        }
    }

    candidates
}

#[cfg(test)]
fn jmdict_resource_candidates(primary: &Path, current_exe: Option<&Path>) -> Vec<PathBuf> {
    bundled_resource_candidates(primary, JMDICT_RESOURCE_REL_PATH, current_exe)
}

fn resolve_bundled_resource_path(
    app: &AppHandle,
    rel_path: &str,
    label: &str,
) -> Result<PathBuf, String> {
    let primary = app
        .path()
        .resolve(rel_path, tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("Failed to resolve {label} resource path: {e}"))?;

    let current_exe = std::env::current_exe().ok();
    let candidates = bundled_resource_candidates(&primary, rel_path, current_exe.as_deref());

    if let Some(found) = candidates.into_iter().find(|path| path.exists()) {
        return Ok(found);
    }

    Err(format!(
        "{label} resource not found at {}",
        primary.display()
    ))
}

static DICTIONARY_BACKEND: OnceLock<Result<Arc<dyn DictionaryBackend>, String>> = OnceLock::new();
static PITCH_ACCENT_INDEX: OnceLock<Result<Arc<KanjiumPitchIndex>, String>> = OnceLock::new();

fn get_dictionary_backend(app: &AppHandle) -> Result<Arc<dyn DictionaryBackend>, String> {
    let result = DICTIONARY_BACKEND.get_or_init(|| {
        let path = resolve_bundled_resource_path(app, JMDICT_RESOURCE_REL_PATH, "JMdict dictionary")?;
        let backend = JmdictCommonBackend::load_from_gz_path(&path)?;
        Ok(Arc::new(backend) as Arc<dyn DictionaryBackend>)
    });

    match result {
        Ok(backend) => Ok(Arc::clone(backend)),
        Err(msg) => Err(msg.clone()),
    }
}

fn get_pitch_accent_index(app: &AppHandle) -> Result<Arc<KanjiumPitchIndex>, String> {
    let result = PITCH_ACCENT_INDEX.get_or_init(|| {
        let path = resolve_bundled_resource_path(
            app,
            KANJIUM_RESOURCE_REL_PATH,
            "Kanjium pitch accent",
        )?;
        let index = KanjiumPitchIndex::load_from_gz_path(&path)?;
        Ok(Arc::new(index))
    });

    match result {
        Ok(index) => Ok(Arc::clone(index)),
        Err(msg) => Err(msg.clone()),
    }
}

// ── Tauri Commands ──────────────────────────────────────────────────────────

#[tauri::command]
pub async fn analyze_japanese_text(text: String) -> Result<JapaneseAnalysis, String> {
    tokio::task::spawn_blocking(move || analyze_japanese(&text))
        .await
        .map_err(|e| format!("Japanese analysis task failed: {e}"))?
}

#[tauri::command]
pub async fn japanese_to_hiragana(text: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || to_hiragana(&text))
        .await
        .map_err(|e| format!("Hiragana conversion task failed: {e}"))?
}

#[tauri::command]
pub async fn lookup_japanese_dictionary(
    app: AppHandle,
    query: String,
    reading_hint: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<DictionaryEntry>, String> {
    let cap = limit.unwrap_or(DEFAULT_LOOKUP_LIMIT);
    tokio::task::spawn_blocking(move || {
        let backend = get_dictionary_backend(&app)?;
        let mut entries = backend.lookup(&query, reading_hint.as_deref(), cap)?;
        if let Ok(pitch_index) = get_pitch_accent_index(&app) {
            for entry in &mut entries {
                pitch_index.enrich_entry(entry);
            }
        }
        Ok(entries)
    })
    .await
    .map_err(|e| format!("Dictionary lookup task failed: {e}"))?
}

#[tauri::command]
pub async fn lookup_sentence_pitch_accents(
    app: AppHandle,
    text: String,
) -> Result<Vec<SentencePitchToken>, String> {
    tokio::task::spawn_blocking(move || {
        let pitch_index = get_pitch_accent_index(&app)?;
        pitch_index.annotate_sentence(&text)
    })
    .await
    .map_err(|e| format!("Pitch accent lookup task failed: {e}"))?
}

#[tauri::command]
pub async fn get_dictionary_metadata(app: AppHandle) -> Result<DictionaryMetadata, String> {
    tokio::task::spawn_blocking(move || {
        let backend = get_dictionary_backend(&app)?;
        Ok(backend.metadata())
    })
    .await
    .map_err(|e| format!("Dictionary metadata task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bundled_jmdict_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(JMDICT_RESOURCE_REL_PATH)
    }

    #[test]
    fn non_japanese_tokens_preserve_surface_without_fabricated_furigana() {
        let analysis = analyze_japanese("N5レベルの練習！AIと100%会話").expect("analyze");
        assert_eq!(analysis.hiragana, "N5れべるのれんしゅう！AIと100%かいわ");

        // Exact titles from user's real quizzes: N5/N4 must NEVER become えいご / にーよん
        let n5_title = to_hiragana("N5レベルの文法と過去形").expect("N5 title");
        assert!(n5_title.starts_with("N5れべるのぶんぽうと"), "got {n5_title}");
        assert!(!n5_title.contains("えいご"));
        assert_eq!(
            to_hiragana("N4レベルの文法と表現").expect("N4 title"),
            "N4れべるのぶんぽうとひょうげん"
        );

        // No Latin/digit/symbol token should ever have a reading or ruby reading
        for tok in &analysis.tokens {
            if !tok.is_japanese {
                assert!(
                    tok.reading.is_none(),
                    "Non-Japanese token '{}' should not get a reading (got {:?})",
                    tok.surface,
                    tok.reading
                );
                for seg in &tok.ruby_segments {
                    assert!(
                        seg.reading.is_none(),
                        "Non-Japanese ruby segment '{}' should not get furigana",
                        seg.text
                    );
                }
            }
        }
    }

    #[test]
    fn ruby_segments_align_okurigana_and_prefixes_cleanly() {
        assert_eq!(
            build_ruby_segments("食べ", Some("たべ")),
            vec![
                RubySegment {
                    text: "食".to_string(),
                    reading: Some("た".to_string()),
                },
                RubySegment {
                    text: "べ".to_string(),
                    reading: None,
                },
            ]
        );
        assert_eq!(
            build_ruby_segments("お父さん", Some("おとうさん")),
            vec![
                RubySegment {
                    text: "お".to_string(),
                    reading: None,
                },
                RubySegment {
                    text: "父".to_string(),
                    reading: Some("とう".to_string()),
                },
                RubySegment {
                    text: "さん".to_string(),
                    reading: None,
                },
            ]
        );
        assert_eq!(
            build_ruby_segments("申し込み", Some("もうしこみ")),
            vec![
                RubySegment {
                    text: "申".to_string(),
                    reading: Some("もう".to_string()),
                },
                RubySegment {
                    text: "し".to_string(),
                    reading: None,
                },
                RubySegment {
                    text: "込".to_string(),
                    reading: Some("こ".to_string()),
                },
                RubySegment {
                    text: "み".to_string(),
                    reading: None,
                },
            ]
        );
        // Pure kana gets no furigana
        assert_eq!(
            build_ruby_segments("コーヒー", Some("こーひー")),
            vec![RubySegment {
                text: "コーヒー".to_string(),
                reading: None,
            }]
        );
    }

    #[test]
    fn evaluates_thirty_tricky_japanese_readings_with_ipadic() {
        // (surface, acceptable_readings) — tested standalone so we observe honest IPADIC behavior.
        let tricky_cases: &[(&str, &[&str])] = &[
            ("今日", &["きょう"]),
            ("日本", &["にほん", "にっぽん"]),
            ("明日", &["あした", "あす"]),
            ("行った", &["いった"]),
            ("一人", &["ひとり"]),
            ("二人", &["ふたり"]),
            ("大人", &["おとな"]),
            ("上手", &["じょうず"]),
            ("下手", &["へた"]),
            ("二十歳", &["はたち"]),
            ("昨日", &["きのう"]),
            ("今年", &["ことし"]),
            ("今朝", &["けさ"]),
            ("お父さん", &["おとうさん"]),
            ("お母さん", &["おかあさん"]),
            ("八百屋", &["やおや"]),
            ("果物", &["くだもの"]),
            ("時計", &["とけい"]),
            ("眼鏡", &["めがね"]),
            ("お土産", &["おみやげ"]),
            ("梅雨", &["つゆ"]),
            ("七夕", &["たなばた"]),
            ("紅葉", &["もみじ", "こうよう"]),
            ("相撲", &["すもう"]),
            ("為替", &["かわせ"]),
            ("人気", &["にんき"]),
            ("市場", &["いちば", "しじょう"]),
            ("一日", &["いちにち", "ついたち"]),
            ("二日", &["ふつか"]),
            ("十日", &["とおか"]),
            ("学校へ行った", &["がっこうへいった"]),
            ("日本語が上手ですね", &["にほんごがじょうずですね"]),
        ];

        let mut exact_hits = 0usize;
        for &(input, expected) in tricky_cases {
            let got = to_hiragana(input).expect("analyze tricky word");
            let matched = expected.contains(&got.as_str());
            if matched {
                exact_hits += 1;
            }
            println!(
                "[IPADIC] {:<14} => {:<18} (expected {:?}) {}",
                input,
                got,
                expected,
                if matched { "OK" } else { "MISMATCH" }
            );
        }

        // With the counter/date/日本 reading exception table, all 32 tricky readings should pass!
        assert_eq!(
            exact_hits,
            tricky_cases.len(),
            "Expected all {} tricky readings to match, got {exact_hits}",
            tricky_cases.len()
        );
    }

    #[test]
    fn reading_exceptions_handle_irregular_counters_dates_and_nihon_safely() {
        let cases = [
            ("一人", "ひとり"),
            ("二人", "ふたり"),
            ("二十歳", "はたち"),
            ("二日", "ふつか"),
            ("三日", "みっか"),
            ("四日", "よっか"),
            ("五日", "いつか"),
            ("六日", "むいか"),
            ("七日", "なのか"),
            ("八日", "ようか"),
            ("九日", "ここのか"),
            ("十日", "とおか"),
            ("二十日", "はつか"),
            ("日本", "にほん"),
            ("日本語", "にほんご"),
            ("日本人", "にほんじん"),
            ("一人で行きました", "ひとりでいきました"),
            ("二人で話しましょう", "ふたりではなしましょう"),
            ("二十歳になりました", "はたちになりました"),
            ("二日から十日まで休みです", "ふつかからとおかまでやすみです"),
            ("二十日に日本へ行きます", "はつかににほんへいきます"),
        ];
        for (input, expected) in cases {
            let analysis = analyze_japanese(input).expect("analyze exception case");
            assert_eq!(
                analysis.hiragana, expected,
                "Reading mismatch for '{input}'"
            );
        }

        // Merged exception token keeps clean ruby_segments and single token boundary
        let hitori = analyze_japanese("一人で行きます").expect("analyze 一人で行きます");
        assert_eq!(hitori.tokens[0].surface, "一人");
        assert_eq!(hitori.tokens[0].reading.as_deref(), Some("ひとり"));
        assert_eq!(
            hitori.tokens[0].ruby_segments,
            vec![RubySegment {
                text: "一人".to_string(),
                reading: Some("ひとり".to_string()),
            }]
        );

        // Compound numerals MUST NOT be mis-rewritten by the single-digit counter/date table
        let eleven_people = to_hiragana("十一人").expect("analyze 十一人");
        assert!(
            !eleven_people.contains("ひとり"),
            "十一人 should not become じゅうひとり (got {eleven_people})"
        );
        let twenty_second = to_hiragana("二十二日").expect("analyze 二十二日");
        assert!(
            !twenty_second.contains("ふつか"),
            "二十二日 should not become にじゅうふつか (got {twenty_second})"
        );
        let twelfth = to_hiragana("十二日").expect("analyze 十二日");
        assert!(
            !twelfth.contains("ふつか"),
            "十二日 should not become じゅうふつか (got {twelfth})"
        );
    }

    #[test]
    fn bare_kana_lookup_returns_multiple_matching_homograph_entries() {
        let path = bundled_jmdict_path();
        let backend = JmdictCommonBackend::load_from_gz_path(&path)
            .expect("bundled jmdict-eng-common.json.gz should load");

        let hashi = backend.lookup("はし", None, 10).expect("lookup はし");
        assert!(
            hashi.len() >= 2,
            "Expected bare kana 'はし' to return multiple homographs (橋/箸/端), got {}",
            hashi.len()
        );
        let toru = backend.lookup("とる", None, 10).expect("lookup とる");
        assert!(
            toru.len() >= 2,
            "Expected bare kana 'とる' to return multiple homographs (取る/撮る/採る), got {}",
            toru.len()
        );
    }

    #[test]
    fn jmdict_common_backend_loads_and_supports_trait_lookup_and_lemmatization() {
        let path = bundled_jmdict_path();
        let backend = JmdictCommonBackend::load_from_gz_path(&path)
            .expect("bundled jmdict-eng-common.json.gz should load");
        let dyn_backend: &dyn DictionaryBackend = &backend;

        let meta = dyn_backend.metadata();
        assert_eq!(meta.source_id, "jmdict-eng-common");
        assert!(meta.entry_count > 20_000, "unexpected entry count: {}", meta.entry_count);
        assert!(meta.license.contains("CC BY-SA 4.0"));
        assert!(meta.attribution.contains("EDRDG"));

        // Exact kanji lookup
        let taberu = dyn_backend.lookup("食べる", None, 5).expect("lookup 食べる");
        assert!(!taberu.is_empty());
        assert!(taberu[0].readings.iter().any(|r| r == "たべる"));
        assert!(taberu[0]
            .senses
            .iter()
            .any(|s| s.glosses.iter().any(|g| g.contains("eat"))));

        // Conjugated form lookup via lindera lemmatization fallback!
        let tabemashita = dyn_backend
            .lookup("食べました", None, 5)
            .expect("lookup 食べました");
        assert!(
            tabemashita
                .iter()
                .any(|e| e.kanji.iter().any(|k| k == "食べる")),
            "Expected conjugated 食べました to resolve to 食べる, got {:?}",
            tabemashita
        );

        // Reading hint disambiguation (中: なか vs ちゅう)
        let naka = dyn_backend
            .lookup("中", Some("なか"), 5)
            .expect("lookup 中 (なか)");
        assert!(!naka.is_empty());
        assert!(naka[0].readings.iter().any(|r| r == "なか"));

        // Other core words
        for word in ["行く", "途中", "今日", "一人", "上手"] {
            let hits = dyn_backend.lookup(word, None, 3).expect("lookup core word");
            assert!(!hits.is_empty(), "Expected dictionary entry for '{word}'");
        }
    }

    #[test]
    fn resource_candidates_include_primary_and_dev_ancestors() {
        let primary = PathBuf::from("/app/target/debug/resources/jmdict-eng-common.json.gz");
        let exe = PathBuf::from("/app/src-tauri/target/debug/tama-desktop");
        let candidates = jmdict_resource_candidates(&primary, Some(&exe));
        assert_eq!(candidates[0], primary);
        assert!(candidates.contains(&PathBuf::from(
            "/app/src-tauri/resources/jmdict-eng-common.json.gz"
        )));
    }

    fn bundled_kanjium_path() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(KANJIUM_RESOURCE_REL_PATH)
    }

    #[test]
    fn parses_kanjium_accent_lists_with_pos_tags_and_deduplicates() {
        assert_eq!(parse_kanjium_accent_list("0"), vec![0]);
        assert_eq!(parse_kanjium_accent_list("0,2"), vec![0, 2]);
        assert_eq!(parse_kanjium_accent_list("(副)0,(名)3"), vec![0, 3]);
        assert_eq!(parse_kanjium_accent_list("(名)2,(代)2,0"), vec![2, 0]);
        assert!(parse_kanjium_accent_list("").is_empty());
    }

    #[test]
    fn kanjium_pitch_index_loads_classic_minimal_pairs_and_loanwords() {
        let index = KanjiumPitchIndex::load_from_gz_path(&bundled_kanjium_path())
            .expect("load bundled kanjium-accents.tsv.gz");
        assert!(index.entry_count() > 100_000);

        // Minimal pairs: 箸 (chopsticks) [1] vs 橋 (bridge) [2] vs 端 (edge) [0]
        assert_eq!(index.lookup("箸", "はし"), vec![1]);
        assert_eq!(index.lookup("橋", "はし"), vec![2]);
        assert_eq!(index.lookup("端", "はし"), vec![0]);

        // 雨 (rain) [1] vs 飴 (candy) [0]
        assert_eq!(index.lookup("雨", "あめ"), vec![1]);
        assert_eq!(index.lookup("飴", "あめ"), vec![0]);

        // Verbs, readings, loanwords, digraphs
        assert_eq!(index.lookup("食べる", "たべる"), vec![2]);
        assert_eq!(index.lookup("日本", "にほん"), vec![2]);
        assert_eq!(index.lookup("日本", "にっぽん"), vec![3]);
        assert_eq!(index.lookup("社会", "しゃかい"), vec![1]);
        assert_eq!(index.lookup("コーヒー", "コーヒー"), vec![3]);
    }

    #[test]
    fn kanjium_enriches_jmdict_entries_and_annotates_sentences_without_stem_fabrication() {
        let dict = JmdictCommonBackend::load_from_gz_path(&bundled_jmdict_path())
            .expect("load jmdict");
        let pitch = KanjiumPitchIndex::load_from_gz_path(&bundled_kanjium_path())
            .expect("load kanjium");

        let mut bridge_hits = dict.lookup("橋", Some("はし"), 3).expect("lookup 橋");
        assert!(!bridge_hits.is_empty());
        pitch.enrich_entry(&mut bridge_hits[0]);
        assert!(
            bridge_hits[0]
                .pitch_accents
                .iter()
                .any(|p| p.reading == "はし" && p.accents.contains(&2)),
            "Expected 橋 (はし) to have pitch [2], got {:?}",
            bridge_hits[0].pitch_accents
        );

        let tokens = pitch
            .annotate_sentence("N5の雨の日に橋を食べました。")
            .expect("annotate sentence");
        assert!(
            tokens.iter().any(|t| !t.is_japanese),
            "Expected non-Japanese tokens from N5"
        );
        assert!(
            tokens
                .iter()
                .filter(|t| !t.is_japanese)
                .all(|t| t.accents.is_empty()),
            "Latin/number tokens must have no pitch"
        );

        let rain = tokens.iter().find(|t| t.surface == "雨").expect("雨 token");
        assert_eq!(rain.accents, vec![1]);

        let bridge = tokens.iter().find(|t| t.surface == "橋").expect("橋 token");
        assert_eq!(bridge.accents, vec![2]);

        // Truncated verb stem `食べ` (from `食べる`) must NOT receive fabricated dictionary accent
        let tabe_stem = tokens.iter().find(|t| t.surface == "食べ").expect("食べ stem");
        assert!(
            tabe_stem.accents.is_empty(),
            "Truncated conjugated stem should not get dictionary-form pitch: {:?}",
            tabe_stem.accents
        );
    }

    #[test]
    fn sentence_pitch_blocks_false_positive_stems_and_prefixes_and_reports_coverage() {
        let pitch = KanjiumPitchIndex::load_from_gz_path(&bundled_kanjium_path())
            .expect("load kanjium");

        // Verify minimal pairs remain exact when uninflected
        let hashi_ga_bridge = pitch.annotate_sentence("橋がある。").expect("bridge");
        assert_eq!(
            hashi_ga_bridge.iter().find(|t| t.surface == "橋").unwrap().accents,
            vec![2]
        );
        let hashi_ga_chopsticks = pitch.annotate_sentence("箸がある。").expect("chopsticks");
        assert_eq!(
            hashi_ga_chopsticks.iter().find(|t| t.surface == "箸").unwrap().accents,
            vec![1]
        );
        let hashi_ga_edge = pitch.annotate_sentence("端がある。").expect("edge");
        assert_eq!(
            hashi_ga_edge.iter().find(|t| t.surface == "端").unwrap().accents,
            vec![0]
        );

        let eight_sentences = [
            "今日はいい天気ですね。",
            "昨日、友達と映画を見ました。",
            "私の趣味は漫画を読むことです。",
            "今、ベトナムにいます。",
            "アイスコーヒーをひとつください。",
            "すみません、もう一度お願いします。",
            "橋の近くのレストランで食べました。",
            "毎日日本語を勉強しています。",
        ];

        let twelve_extra_sentences = [
            "朝ごはんはパンとコーヒーでした。",
            "次の電車は何時に来ますか。",
            "図書館で新しい本を借りました。",
            "来週、家族と京都へ旅行に行きます。",
            "この問題は少し難しいですね。",
            "駅の前で友達と待ち合わせます。",
            "夜は静かな部屋で音楽を聞きます。",
            "雨が降っていますから傘を持ってください。",
            "仕事の後でスーパーで野菜を買います。",
            "日本の料理はとても美味しいと思います。",
            "写真を撮ってもいいですか。",
            "明日、病院へ行く予定です。",
        ];

        let measure = |label: &str, sentences: &[&str]| -> (usize, usize, usize, usize) {
            let mut content_total = 0usize;
            let mut content_shown = 0usize;
            let mut content_incl_prefix_total = 0usize;
            let mut conjugated_skipped = 0usize;

            println!("\n=== COVERAGE: {label} ===");
            for sent in sentences {
                let toks = pitch.annotate_sentence(sent).expect("annotate");
                println!("SENT: {sent}");
                for t in &toks {
                    let is_func = matches!(
                        t.pos.as_str(),
                        "記号" | "補助記号" | "助詞" | "助動詞" | "接続詞"
                    );
                    let is_prefix = t.pos == "接頭詞";
                    let is_content = t.is_japanese && !is_func && !is_prefix;
                    let is_content_incl_prefix = t.is_japanese && !is_func;
                    if is_content_incl_prefix {
                        content_incl_prefix_total += 1;
                    }
                    if is_content {
                        content_total += 1;
                        if !t.accents.is_empty() {
                            content_shown += 1;
                        } else if t.surface != t.base_form {
                            conjugated_skipped += 1;
                        }
                    }
                    if !is_func {
                        let status = if t.accents.is_empty() {
                            "SKIP".to_string()
                        } else {
                            format!("SHOW {:?}", t.accents)
                        };
                        println!(
                            "  ({} | base={} | pos={}) -> {}",
                            t.surface, t.base_form, t.pos, status
                        );
                    }
                }
            }
            println!(
                "SUMMARY [{label}]: shown={content_shown}/{content_total} ({:.1}% excl. 接頭詞), {content_shown}/{content_incl_prefix_total} ({:.1}% incl. 接頭詞), conjugated_skipped={conjugated_skipped}/{content_total} ({:.1}%)",
                100.0 * content_shown as f32 / content_total.max(1) as f32,
                100.0 * content_shown as f32 / content_incl_prefix_total.max(1) as f32,
                100.0 * conjugated_skipped as f32 / content_total.max(1) as f32,
            );
            (content_shown, content_total, content_incl_prefix_total, conjugated_skipped)
        };

        let (s8, t8, tp8, c8) = measure("8 core sentences", &eight_sentences);
        let (s12, t12, tp12, c12) = measure("12 extra sentences", &twelve_extra_sentences);
        let st = s8 + s12;
        let tt = t8 + t12;
        let tpt = tp8 + tp12;
        let ct = c8 + c12;
        println!(
            "\nSUMMARY [ALL 20]: shown={st}/{tt} ({:.1}% excl. 接頭詞), {st}/{tpt} ({:.1}% incl. 接頭詞), conjugated_skipped={ct}/{tt} ({:.1}%)",
            100.0 * st as f32 / tt.max(1) as f32,
            100.0 * st as f32 / tpt.max(1) as f32,
            100.0 * ct as f32 / tt.max(1) as f32,
        );

        // Assert zero false-positive 1-mora stems (`い`, `し`) or prefix (`お`) in key sentences.
        let beto = pitch.annotate_sentence("今、ベトナムにいます。").unwrap();
        assert!(beto.iter().filter(|t| t.surface == "い").all(|t| t.accents.is_empty()));

        let onegai = pitch.annotate_sentence("すみません、もう一度お願いします。").unwrap();
        assert!(onegai.iter().filter(|t| t.surface == "お").all(|t| t.accents.is_empty()));
        assert!(onegai.iter().filter(|t| t.surface == "し").all(|t| t.accents.is_empty()));

        let study = pitch.annotate_sentence("毎日日本語を勉強しています。").unwrap();
        assert!(study.iter().filter(|t| t.surface == "し").all(|t| t.accents.is_empty()));
        assert!(study.iter().filter(|t| t.surface == "い").all(|t| t.accents.is_empty()));
    }

    #[test]
    fn sentence_pitch_dump_58_tokens_and_verify_o_prefix_split() {
        let pitch = KanjiumPitchIndex::load_from_gz_path(&bundled_kanjium_path())
            .expect("load kanjium");

        let twenty_sentences = [
            "今日はいい天気ですね。",
            "昨日、友達と映画を見ました。",
            "私の趣味は漫画を読むことです。",
            "今、ベトナムにいます。",
            "アイスコーヒーをひとつください。",
            "すみません、もう一度お願いします。",
            "橋の近くのレストランで食べました。",
            "毎日日本語を勉強しています。",
            "朝ごはんはパンとコーヒーでした。",
            "次の電車は何時に来ますか。",
            "図書館で新しい本を借りました。",
            "来週、家族と京都へ旅行に行きます。",
            "この問題は少し難しいですね。",
            "駅の前で友達と待ち合わせます。",
            "夜は静かな部屋で音楽を聞きます。",
            "雨が降っていますから傘を持ってください。",
            "仕事の後でスーパーで野菜を買います。",
            "日本の料理はとても美味しいと思います。",
            "写真を撮ってもいいですか。",
            "明日、病院へ行く予定です。",
        ];

        println!("\n=== SHOWN TOKENS (20 sentences) ===");
        let mut idx = 0usize;
        for sent in &twenty_sentences {
            let toks = pitch.annotate_sentence(sent).expect("annotate");
            for t in &toks {
                if t.is_japanese && !t.accents.is_empty() {
                    idx += 1;
                    let sentence_reading = t.reading.as_deref().unwrap_or("-");
                    let diagram_reading = t
                        .reading
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(&t.surface);
                    let ui_accents: Vec<u8> = t.accents.iter().copied().take(2).collect();
                    println!(
                        "{idx:02} | {sent} | {} | pos={} | sent_read={sentence_reading} | diag_read={diagram_reading} | kanjium={:?} | ui={ui_accents:?}",
                        t.surface, t.pos, t.accents
                    );
                }
            }
        }
        assert_eq!(idx, 55);

        // FIX-PITCH-2 assertions: compounds merged from Kanjium with matching readings
        let ice = pitch.annotate_sentence("アイスコーヒーをひとつください。").unwrap();
        let ice_tok = ice.iter().find(|t| t.surface == "アイスコーヒー").expect("アイスコーヒー merged");
        assert_eq!(ice_tok.reading.as_deref(), Some("あいすこーひー"));
        assert_eq!(ice_tok.accents, vec![6, 4]);

        let breakfast = pitch.annotate_sentence("朝ごはんはパンとコーヒーでした。").unwrap();
        let bf_tok = breakfast.iter().find(|t| t.surface == "朝ごはん").expect("朝ごはん merged");
        assert_eq!(bf_tok.reading.as_deref(), Some("あさごはん"));
        assert_eq!(bf_tok.accents, vec![3]);

        let nanji = pitch.annotate_sentence("次の電車は何時に来ますか。").unwrap();
        let nj_tok = nanji.iter().find(|t| t.surface == "何時").expect("何時 merged");
        assert_eq!(nj_tok.reading.as_deref(), Some("なんじ"));
        assert_eq!(nj_tok.accents, vec![1]);

        // 毎日日本語 must NOT lose 毎日 or 日本語
        let daily_jp = pitch.annotate_sentence("毎日日本語を勉強しています。").unwrap();
        assert_eq!(daily_jp.iter().find(|t| t.surface == "毎日").unwrap().accents, vec![1]);
        assert_eq!(daily_jp.iter().find(|t| t.surface == "日本語").unwrap().accents, vec![0]);

        // 仕事の後で must hide 後 (非自立 / misleading のち reading)
        let after_work = pitch.annotate_sentence("仕事の後でスーパーで野菜を買います。").unwrap();
        let ato_tok = after_work.iter().find(|t| t.surface == "後").expect("後 token present");
        assert!(ato_tok.accents.is_empty(), "expected 後 to be hidden, got {:?}", ato_tok.accents);

        let o_prefix_sentences = [
            "お水をください。",
            "お茶を飲みます。",
            "お名前は何ですか。",
            "お仕事をしています。",
            "お会計をお願いします。",
            "お皿を洗います。",
            "お時間をください。",
            "お先に失礼します。",
            "お電話ありがとうございます。",
        ];

        println!("\n=== O-PREFIX (接頭詞) REAL TOKENIZER CHECK ===");
        let mut split_o_prefix_count = 0usize;
        for sent in &o_prefix_sentences {
            let toks = pitch.annotate_sentence(sent).expect("annotate");
            println!("SENT: {sent}");
            for t in &toks {
                if t.surface == "お" && t.pos == "接頭詞" {
                    split_o_prefix_count += 1;
                    assert!(
                        t.accents.is_empty(),
                        "prefix お in '{sent}' unexpectedly got accents {:?}",
                        t.accents
                    );
                }
                let shown = if t.accents.is_empty() {
                    "SKIP".to_string()
                } else {
                    format!(
                        "SHOW read={} accents={:?}",
                        t.reading.as_deref().unwrap_or(&t.surface),
                        t.accents
                    )
                };
                println!(
                    "  ({} | base={} | pos={} | read={}) -> {shown}",
                    t.surface,
                    t.base_form,
                    t.pos,
                    t.reading.as_deref().unwrap_or("-")
                );
            }
        }
        println!("SPLIT お AS 接頭詞 COUNT: {split_o_prefix_count}");
        assert!(
            split_o_prefix_count >= 3,
            "expected multiple real sentences where IPADIC splits お as 接頭詞, got {split_o_prefix_count}"
        );
        // お電話 IS in Kanjium (おでんわ [2]) so it merges cleanly; unmerged お+名詞 hides bare noun.
        let odenwa = pitch.annotate_sentence("お電話ありがとうございます。").unwrap();
        let odenwa_tok = odenwa.iter().find(|t| t.surface == "お電話").expect("お電話 merged");
        assert_eq!(odenwa_tok.reading.as_deref(), Some("おでんわ"));
        assert_eq!(odenwa_tok.accents, vec![2]);
        let omizu = pitch.annotate_sentence("お水をください。").unwrap();
        assert!(omizu.iter().find(|t| t.surface == "水").unwrap().accents.is_empty());
    }
}
