use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{CONTENT_RANGE, RANGE};
use reqwest::StatusCode;
use sevenz_rust2::{ArchiveEntry, Error as SevenZError};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

const HASH_BUFFER_BYTES: usize = 128 * 1024;
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard cap on total uncompressed bytes extracted from a single 7z archive (4 GiB)
/// to mitigate decompression-bomb ("7z bomb") attacks.
pub const MAX_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// Prefix used to distinguish security rejections (path traversal, symlink escape,
/// extraction size limit) from benign format/compatibility errors.
pub const SECURITY_REJECTED_PREFIX: &str = "SECURITY_REJECTED:";
#[cfg(unix)]
const MAX_SYMLINK_TARGET_BYTES: usize = 4096;

/// Returns true when an extraction error represents a security policy rejection
/// that must NEVER be retried with an external fallback extractor.
pub fn is_security_extraction_error(err: &str) -> bool {
    err.contains(SECURITY_REJECTED_PREFIX)
}

/// Compute lowercase hexadecimal SHA-256 digest of a file on disk.
pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("Failed to open file for SHA-256: {e}"))?;
    let mut reader = BufReader::with_capacity(HASH_BUFFER_BYTES, file);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];

    loop {
        let n = reader
            .read(&mut buf)
            .map_err(|e| format!("Failed to read file for SHA-256: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }

    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn verify_file_sha256(path: &Path, expected_hex: &str) -> Result<(), String> {
    let expected = expected_hex.trim().to_ascii_lowercase();
    let actual = compute_file_sha256(path)?;
    if actual != expected {
        return Err(format!(
            "SHA-256 checksum mismatch (expected {expected}, got {actual}). The download may be corrupted or the upstream release may have been updated; please retry or check for a newer app version."
        ));
    }
    Ok(())
}

pub fn partial_path_for(dest: &Path) -> PathBuf {
    let mut name = dest
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "download".into());
    name.push(".partial");
    dest.with_file_name(name)
}

fn parse_content_range_total(header_value: &str) -> Option<u64> {
    // Format: "bytes start-end/total"
    let (_, total_part) = header_value.rsplit_once('/')?;
    if total_part.trim() == "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

/// Download a file to `<dest>.partial`, supporting HTTP `Range` resume,
/// cancellation via `cancel_flag`, and full-file SHA-256 verification before
/// atomically renaming to `dest`.
///
/// Behavior on errors:
/// - `expected_sha256 == None` & `!allow_unverified`: refuses immediately with an
///   explicit error (never downloads unverified binaries silently).
/// - Cancel / HTTP 4xx-5xx / SHA-256 mismatch: removes `.partial`.
/// - Transient mid-stream network error: keeps `.partial` so the next attempt
///   can resume from the saved byte offset.
pub async fn download_verified_file<F>(
    url: &str,
    dest: &Path,
    expected_sha256: Option<&str>,
    allow_unverified: bool,
    cancel_flag: &AtomicBool,
    mut on_progress: F,
) -> Result<u64, String>
where
    F: FnMut(u64, u64, u32),
{
    if expected_sha256.is_none() && !allow_unverified {
        return Err(
            "UNVERIFIED_SHA256: No verified SHA-256 checksum is pinned for this file. Refusing silent unverified download."
                .to_string(),
        );
    }

    if cancel_flag.load(Ordering::Relaxed) {
        return Err("Download cancelled".to_string());
    }

    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("Failed to create destination directory: {e}"))?;
    }

    let partial = partial_path_for(dest);
    let mut existing_len = tokio::fs::metadata(&partial)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .read_timeout(DOWNLOAD_READ_TIMEOUT)
        .build()
        .map_err(|e| format!("Failed to initialize HTTP client: {e}"))?;
    let mut request = client.get(url);
    if existing_len > 0 {
        request = request.header(RANGE, format!("bytes={existing_len}-"));
    }

    let mut response = request
        .send()
        .await
        .map_err(|e| format!("Download request failed: {e}"))?;

    // If server returns 416 Range Not Satisfiable, either `.partial` is already
    // complete or stale/corrupt. Check SHA-256 first before restarting fresh.
    if response.status() == StatusCode::RANGE_NOT_SATISFIABLE && existing_len > 0 {
        if let Some(expected) = expected_sha256 {
            let partial_check = partial.clone();
            let expected_owned = expected.to_string();
            let already_valid = tokio::task::spawn_blocking(move || {
                verify_file_sha256(&partial_check, &expected_owned).is_ok()
            })
            .await
            .unwrap_or(false);

            if already_valid {
                on_progress(existing_len, existing_len, 100);
                tokio::fs::rename(&partial, dest)
                    .await
                    .map_err(|e| format!("Failed to finalize downloaded file: {e}"))?;
                return Ok(existing_len);
            }
        }

        let _ = tokio::fs::remove_file(&partial).await;
        existing_len = 0;
        response = client
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Download retry request failed: {e}"))?;
    }

    if !response.status().is_success() {
        let status = response.status();
        let _ = tokio::fs::remove_file(&partial).await;
        return Err(format!("Download failed with HTTP status: {status}"));
    }

    let resuming = response.status() == StatusCode::PARTIAL_CONTENT && existing_len > 0;
    let total: u64 = if resuming {
        response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_total)
            .unwrap_or_else(|| existing_len + response.content_length().unwrap_or(0))
    } else {
        existing_len = 0;
        response.content_length().unwrap_or(0)
    };

    let mut file = if resuming {
        tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&partial)
            .await
            .map_err(|e| format!("Failed to open partial file for resume: {e}"))?
    } else {
        tokio::fs::File::create(&partial)
            .await
            .map_err(|e| format!("Failed to create partial file: {e}"))?
    };

    let mut downloaded = existing_len;
    let mut last_emit_percent: u32 = if total > 0 && downloaded > 0 {
        ((downloaded as f64 / total as f64) * 100.0).min(100.0) as u32
    } else {
        0
    };
    if resuming && downloaded > 0 {
        on_progress(downloaded, total, last_emit_percent);
    }

    let mut stream = response.bytes_stream();
    while let Some(chunk_res) = stream.next().await {
        if cancel_flag.load(Ordering::Relaxed) {
            drop(file);
            let _ = tokio::fs::remove_file(&partial).await;
            return Err("Download cancelled".to_string());
        }

        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                // Keep `.partial` on transient stream failure so next attempt resumes.
                let _ = file.flush().await;
                return Err(format!("Download stream error: {e}"));
            }
        };

        if let Err(e) = file.write_all(&chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(format!("Write error: {e}"));
        }

        downloaded += chunk.len() as u64;
        let percent = if total > 0 {
            ((downloaded as f64 / total as f64) * 100.0).min(100.0) as u32
        } else {
            0
        };
        if percent != last_emit_percent {
            last_emit_percent = percent;
            on_progress(downloaded, total, percent);
        }
    }

    if cancel_flag.load(Ordering::Relaxed) {
        drop(file);
        let _ = tokio::fs::remove_file(&partial).await;
        return Err("Download cancelled".to_string());
    }

    file.flush()
        .await
        .map_err(|e| format!("Flush error: {e}"))?;
    drop(file);

    if let Some(expected) = expected_sha256 {
        let partial_clone = partial.clone();
        let expected_owned = expected.to_string();
        let verify_res = tokio::task::spawn_blocking(move || {
            verify_file_sha256(&partial_clone, &expected_owned)
        })
        .await
        .map_err(|e| format!("SHA-256 verification task failed: {e}"))?;

        if let Err(err) = verify_res {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(err);
        }
    }

    tokio::fs::rename(&partial, dest)
        .await
        .map_err(|e| format!("Failed to rename downloaded file: {e}"))?;

    Ok(downloaded)
}

// ── Safe 7z extraction (single-file path + symlink & traversal hardening) ───

fn is_unix_symlink_entry(entry: &ArchiveEntry) -> bool {
    entry.has_windows_attributes
        && (entry.windows_attributes & 0x8000) != 0
        && ((entry.windows_attributes >> 16) & 0o170000) == 0o120000
}

fn security_err(msg: impl Into<String>) -> String {
    let message = msg.into();
    if message.starts_with(SECURITY_REJECTED_PREFIX) {
        message
    } else {
        format!("{SECURITY_REJECTED_PREFIX} {message}")
    }
}

/// Defense-in-depth validation of an archive entry path before writing anything:
/// - Rejects `..`, root/prefix components, backslashes escaping `dest_root`, and empty names.
/// - Checks every existing path component below `dest_root` to ensure no parent
///   is a symlink (blocks 2-step symlink-escape attacks).
pub fn validate_entry_path(dest_root: &Path, entry_name: &str) -> Result<PathBuf, String> {
    let joined = sevenz_rust2::safe_join(dest_root, entry_name)
        .map_err(|e| security_err(format!("Rejected unsafe archive entry '{entry_name}': {e}")))?;

    let rel = joined.strip_prefix(dest_root).map_err(|_| {
        security_err(format!(
            "Rejected archive entry escaping destination root: '{entry_name}'"
        ))
    })?;

    if rel.as_os_str().is_empty() {
        return Err(security_err(format!(
            "Rejected empty archive entry path: '{entry_name}'"
        )));
    }

    let mut current = dest_root.to_path_buf();
    for component in rel.components() {
        match component {
            Component::Normal(part) => {
                current.push(part);
                match std::fs::symlink_metadata(&current) {
                    Ok(meta) if meta.file_type().is_symlink() => {
                        return Err(security_err(format!(
                            "Rejected archive entry traversing symlink '{}': '{entry_name}'",
                            current.display()
                        )));
                    }
                    Ok(_) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
                    Err(e) => {
                        return Err(format!(
                            "Failed to inspect path component '{}': {e}",
                            current.display()
                        ));
                    }
                }
            }
            _ => {
                return Err(security_err(format!(
                    "Rejected archive entry with disallowed path component: '{entry_name}'"
                )));
            }
        }
    }

    Ok(joined)
}

/// Validate that a Unix symlink target is relative and resolves strictly inside
/// `dest_root` (rejecting absolute targets, NUL bytes, or `..` escapes).
#[cfg(unix)]
pub fn validate_safe_relative_symlink(
    dest_root: &Path,
    link_path: &Path,
    raw_target: &str,
) -> Result<PathBuf, String> {
    if raw_target.is_empty() || raw_target.contains('\0') {
        return Err(security_err("Rejected empty or NUL symlink target"));
    }
    if raw_target.starts_with('/') || raw_target.starts_with('\\') {
        return Err(security_err(format!(
            "Rejected absolute symlink target: '{raw_target}'"
        )));
    }

    let target_path = Path::new(raw_target);
    if target_path.is_absolute() {
        return Err(security_err(format!(
            "Rejected absolute symlink target: '{raw_target}'"
        )));
    }

    let rel_parent = link_path
        .parent()
        .and_then(|p| p.strip_prefix(dest_root).ok())
        .ok_or_else(|| security_err("Symlink path is outside destination root"))?;

    let mut stack: Vec<std::ffi::OsString> = rel_parent
        .components()
        .filter_map(|c| match c {
            Component::Normal(p) => Some(p.to_os_string()),
            _ => None,
        })
        .collect();

    for component in target_path.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => stack.push(part.to_os_string()),
            Component::ParentDir => {
                if stack.pop().is_none() {
                    return Err(security_err(format!(
                        "Rejected symlink escaping destination root: '{raw_target}'"
                    )));
                }
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(security_err(format!(
                    "Rejected symlink with root/prefix component: '{raw_target}'"
                )));
            }
        }
    }

    if stack.is_empty() {
        return Err(security_err(format!(
            "Rejected symlink targeting destination root itself: '{raw_target}'"
        )));
    }

    Ok(target_path.to_path_buf())
}

struct LimitedByteReader<'a> {
    inner: &'a mut dyn Read,
    total_extracted: &'a mut u64,
    max_extracted: u64,
    exceeded: bool,
}

impl Read for LimitedByteReader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if n == 0 {
            return Ok(0);
        }
        let next = self.total_extracted.saturating_add(n as u64);
        if next > self.max_extracted {
            self.exceeded = true;
            return Err(std::io::Error::new(
                std::io::ErrorKind::FileTooLarge,
                security_err(format!(
                    "Archive extraction exceeded maximum allowed size of {} bytes",
                    self.max_extracted
                )),
            ));
        }
        *self.total_extracted = next;
        Ok(n)
    }
}

fn extract_entry_safe(
    dest_root: &Path,
    entry: &ArchiveEntry,
    reader: &mut dyn Read,
    dest_path: &PathBuf,
    total_extracted: &mut u64,
    max_extracted_bytes: u64,
) -> Result<bool, SevenZError> {
    if entry.is_directory() && (entry.name() == "." || entry.name() == "./" || entry.name().is_empty()) {
        return Ok(true);
    }

    let validated =
        validate_entry_path(dest_root, entry.name()).map_err(|e| SevenZError::Other(e.into()))?;
    if &validated != dest_path {
        return Err(SevenZError::Other(
            security_err(format!(
                "Archive path validation mismatch for '{}'",
                entry.name()
            ))
            .into(),
        ));
    }

    if !entry.is_directory() {
        let declared_size = entry.size();
        if total_extracted.saturating_add(declared_size) > max_extracted_bytes {
            return Err(SevenZError::Other(
                security_err(format!(
                    "Archive extraction exceeded maximum allowed size of {max_extracted_bytes} bytes (entry '{}' declares {declared_size} bytes)",
                    entry.name()
                ))
                .into(),
            ));
        }
    }

    if !entry.is_directory() && is_unix_symlink_entry(entry) {
        #[cfg(unix)]
        {
            let mut raw_bytes = Vec::new();
            reader
                .take((MAX_SYMLINK_TARGET_BYTES + 1) as u64)
                .read_to_end(&mut raw_bytes)
                .map_err(SevenZError::from)?;
            if raw_bytes.len() > MAX_SYMLINK_TARGET_BYTES {
                return Err(SevenZError::Other(
                    security_err(format!("Symlink target too long for '{}'", entry.name())).into(),
                ));
            }
            let target_str = String::from_utf8(raw_bytes).map_err(|_| {
                SevenZError::Other(
                    security_err(format!("Non-UTF-8 symlink target for '{}'", entry.name())).into(),
                )
            })?;
            let safe_target = validate_safe_relative_symlink(dest_root, dest_path, &target_str)
                .map_err(|e| SevenZError::Other(e.into()))?;

            if let Some(parent) = dest_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            if std::fs::symlink_metadata(dest_path).is_ok() {
                std::fs::remove_file(dest_path)?;
            }
            std::os::unix::fs::symlink(&safe_target, dest_path)?;
            return Ok(true);
        }

        #[cfg(not(unix))]
        {
            // Explicitly skip Unix symlinks on Windows without failing extraction
            // or writing broken text stubs.
            let _ = std::io::copy(reader, &mut std::io::sink());
            log::info!(
                "Skipping Unix symlink entry '{}' on non-Unix platform",
                entry.name()
            );
            return Ok(true);
        }
    }

    let mut limited_reader = LimitedByteReader {
        inner: reader,
        total_extracted,
        max_extracted: max_extracted_bytes,
        exceeded: false,
    };
    let result = sevenz_rust2::default_entry_extract_fn(entry, &mut limited_reader, dest_path);
    if limited_reader.exceeded {
        let _ = std::fs::remove_file(dest_path);
        return Err(SevenZError::Other(
            security_err(format!(
                "Archive extraction exceeded maximum allowed size of {max_extracted_bytes} bytes"
            ))
            .into(),
        ));
    }
    result
}

/// Safely extract a `.7z` archive from any `Read + Seek` source into `dest_dir`
/// with an explicit uncompressed byte limit.
pub fn extract_7z_reader_safe_with_limit<R: Read + Seek>(
    reader: R,
    dest_dir: &Path,
    max_extracted_bytes: u64,
) -> Result<(), String> {
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("Failed to create extraction directory: {e}"))?;
    let dest_root = dest_dir.to_path_buf();
    let mut total_extracted: u64 = 0;

    sevenz_rust2::decompress_with_extract_fn(reader, dest_dir, |entry, data, path| {
        extract_entry_safe(
            &dest_root,
            entry,
            data,
            path,
            &mut total_extracted,
            max_extracted_bytes,
        )
    })
    .map_err(|e| {
        let msg = e.to_string();
        if is_security_extraction_error(&msg) {
            msg
        } else {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("unsafe")
                || lower.contains("traversal")
                || lower.contains("escape")
                || lower.contains("parent")
                || lower.contains("symlink")
            {
                security_err(format!("7z extraction failed: {msg}"))
            } else {
                format!("7z extraction failed: {msg}")
            }
        }
    })
}

/// Safely extract a `.7z` archive from any `Read + Seek` source into `dest_dir`.
pub fn extract_7z_reader_safe<R: Read + Seek>(reader: R, dest_dir: &Path) -> Result<(), String> {
    extract_7z_reader_safe_with_limit(reader, dest_dir, MAX_EXTRACTED_BYTES)
}

/// Sequential `Read + Seek` view across split multi-volume archive files
/// (e.g. `.7z.001`, `.7z.002`, ...) without concatenating files on disk.
pub struct MultiVolumeReader {
    parts: Vec<(File, u64, u64)>, // (file, start_offset, part_len)
    total_len: u64,
    pos: u64,
}

impl MultiVolumeReader {
    pub fn open(paths: &[PathBuf]) -> std::io::Result<Self> {
        if paths.is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "MultiVolumeReader requires at least one volume file",
            ));
        }

        let mut parts = Vec::with_capacity(paths.len());
        let mut offset = 0u64;
        for path in paths {
            let file = File::open(path)?;
            let len = file.metadata()?.len();
            parts.push((file, offset, len));
            offset = offset.checked_add(len).ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Combined volume size overflowed u64",
                )
            })?;
        }

        Ok(Self {
            parts,
            total_len: offset,
            pos: 0,
        })
    }
}

impl Read for MultiVolumeReader {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() || self.pos >= self.total_len {
            return Ok(0);
        }

        for (file, start, len) in &mut self.parts {
            let end = *start + *len;
            if self.pos >= *start && self.pos < end {
                let local_offset = self.pos - *start;
                let max_read = ((end - self.pos) as usize).min(buf.len());
                file.seek(SeekFrom::Start(local_offset))?;
                let n = file.read(&mut buf[..max_read])?;
                self.pos += n as u64;
                return Ok(n);
            }
        }

        Ok(0)
    }
}

impl Seek for MultiVolumeReader {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next = match style {
            SeekFrom::Start(offset) => Some(offset),
            SeekFrom::End(delta) => self.total_len.checked_add_signed(delta),
            SeekFrom::Current(delta) => self.pos.checked_add_signed(delta),
        };

        let Some(new_pos) = next else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Invalid seek to a negative or overflowing position",
            ));
        };

        self.pos = new_pos;
        Ok(self.pos)
    }
}

/// Discover consecutive split-volume files when `first_path` ends with `.001`
/// (e.g. `archive.7z.001`, `archive.7z.002`, ...).
pub fn discover_volume_parts(first_path: &Path) -> Vec<PathBuf> {
    let mut parts = vec![first_path.to_path_buf()];
    let Some(file_name) = first_path.file_name().and_then(|n| n.to_str()) else {
        return parts;
    };
    let Some(prefix) = file_name.strip_suffix(".001") else {
        return parts;
    };

    for idx in 2..=999 {
        let candidate = first_path.with_file_name(format!("{prefix}.{idx:03}"));
        if candidate.exists() {
            parts.push(candidate);
        } else {
            break;
        }
    }
    parts
}

/// Safely extract a single `.7z` / `.7z.001` archive (or consecutive split
/// `.7z.001`/`.7z.002` volumes) into `dest_dir`.
pub fn extract_7z_file_safe(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let parts = discover_volume_parts(archive_path);
    if parts.len() == 1 {
        let file = File::open(archive_path)
            .map_err(|e| format!("Failed to open archive '{}': {e}", archive_path.display()))?;
        extract_7z_reader_safe(file, dest_dir)
    } else {
        let reader = MultiVolumeReader::open(&parts).map_err(|e| {
            format!(
                "Failed to open multi-volume archive '{}' ({} parts): {e}",
                archive_path.display(),
                parts.len()
            )
        })?;
        extract_7z_reader_safe(reader, dest_dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "tama-downloads-test-{tag}-{}-{unique}",
                std::process::id()
            ));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn build_7z_in_memory(entries: Vec<(ArchiveEntry, Option<&[u8]>)>) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::<u8>::new());
        {
            let mut writer = sevenz_rust2::ArchiveWriter::new(&mut cursor).expect("create writer");
            for (entry, data) in entries {
                let reader = data.map(Cursor::new);
                writer
                    .push_archive_entry(entry, reader)
                    .expect("push archive entry");
            }
            writer.finish().expect("finish 7z archive");
        }
        cursor.into_inner()
    }

    fn file_entry(name: &str, unix_mode: Option<u32>) -> ArchiveEntry {
        let mut entry = ArchiveEntry::new_file(name);
        if let Some(mode) = unix_mode {
            entry.has_windows_attributes = true;
            entry.windows_attributes = (mode << 16) | 0x8000;
        }
        entry
    }

    #[test]
    fn sha256_verification_accepts_match_and_rejects_mismatch() {
        let tmp = TempDir::new("sha256");
        let file_path = tmp.path.join("sample.bin");
        std::fs::write(&file_path, b"hello tama").expect("write sample");

        // echo -n "hello tama" | sha256sum
        let digest = compute_file_sha256(&file_path).expect("compute digest");
        assert_eq!(digest.len(), 64);
        assert!(verify_file_sha256(&file_path, &digest).is_ok());
        assert!(verify_file_sha256(&file_path, &digest.to_uppercase()).is_ok());

        let wrong = "0".repeat(64);
        let err = verify_file_sha256(&file_path, &wrong).expect_err("must reject wrong hash");
        assert!(err.contains("SHA-256 checksum mismatch"));
    }

    #[test]
    fn extract_rejects_parent_dir_traversal_archive() {
        let tmp = TempDir::new("traversal");
        let dest = tmp.path.join("extract");
        let bytes = build_7z_in_memory(vec![(file_entry("../evil.txt", None), Some(b"pwned"))]);

        let err = extract_7z_reader_safe(Cursor::new(bytes), &dest)
            .expect_err("must reject ../ traversal");
        assert!(
            err.to_ascii_lowercase().contains("unsafe")
                || err.to_ascii_lowercase().contains("escape")
                || err.to_ascii_lowercase().contains("parent")
                || err.to_ascii_lowercase().contains(".."),
            "unexpected error: {err}"
        );
        assert!(!tmp.path.join("evil.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn extract_rejects_escaping_symlink_archive() {
        let tmp = TempDir::new("symlink_escape");
        let dest = tmp.path.join("extract");

        // Relative symlink escaping dest root
        let rel_escape = build_7z_in_memory(vec![(
            file_entry("sub/bad_link", Some(0o120777)),
            Some(b"../../outside.txt"),
        )]);
        let err1 = extract_7z_reader_safe(Cursor::new(rel_escape), &dest)
            .expect_err("must reject relative escaping symlink");
        assert!(err1.contains("escaping destination root"), "err1={err1}");
        assert!(!dest.join("sub/bad_link").exists());

        // Absolute symlink pointing to /etc/passwd
        let abs_escape = build_7z_in_memory(vec![(
            file_entry("abs_link", Some(0o120777)),
            Some(b"/etc/passwd"),
        )]);
        let err2 = extract_7z_reader_safe(Cursor::new(abs_escape), &dest)
            .expect_err("must reject absolute symlink");
        assert!(err2.contains("absolute symlink"), "err2={err2}");
        assert!(!dest.join("abs_link").exists());
    }

    #[cfg(unix)]
    #[test]
    fn extract_blocks_two_step_symlink_escape_attack() {
        let tmp = TempDir::new("two_step_symlink");
        let dest = tmp.path.join("extract");

        // Entry 1: valid relative symlink `escape_dir -> real_dir` inside dest.
        // Entry 2: attempts to write a file THROUGH that symlink directory.
        // Defense-in-depth MUST block writing through any symlink parent!
        let archive = build_7z_in_memory(vec![
            (ArchiveEntry::new_directory("real_dir"), None),
            (
                file_entry("escape_dir", Some(0o120777)),
                Some(b"real_dir"),
            ),
            (
                file_entry("escape_dir/pwned.txt", Some(0o100644)),
                Some(b"should not be written through symlink"),
            ),
        ]);

        let err = extract_7z_reader_safe(Cursor::new(archive), &dest)
            .expect_err("must block 2-step write through symlink parent");
        assert!(
            err.to_ascii_lowercase().contains("link"),
            "expected symlink rejection, got: {err}"
        );
        assert!(!dest.join("real_dir/pwned.txt").exists());
    }

    #[cfg(unix)]
    #[test]
    fn extract_preserves_valid_relative_symlink_and_executable_mode() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = TempDir::new("valid_unix");
        let dest = tmp.path.join("extract");

        let archive = build_7z_in_memory(vec![
            (
                file_entry("engine/run", Some(0o100755)),
                Some(b"#!/bin/sh\necho ok\n"),
            ),
            (
                file_entry("engine/libs/libfoo.so.1", Some(0o100644)),
                Some(b"ELF-bytes"),
            ),
            (
                file_entry("engine/libfoo.so", Some(0o120777)),
                Some(b"libs/libfoo.so.1"),
            ),
        ]);

        extract_7z_reader_safe(Cursor::new(archive), &dest).expect("valid archive must extract");

        let run_meta = std::fs::metadata(dest.join("engine/run")).expect("run metadata");
        assert!(
            run_meta.permissions().mode() & 0o111 != 0,
            "executable bit must be preserved on engine/run"
        );

        let link_meta =
            std::fs::symlink_metadata(dest.join("engine/libfoo.so")).expect("symlink metadata");
        assert!(link_meta.file_type().is_symlink(), "must be real symlink");
        assert_eq!(
            std::fs::read_link(dest.join("engine/libfoo.so")).expect("read_link"),
            PathBuf::from("libs/libfoo.so.1")
        );
    }

    #[test]
    fn extract_handles_multi_volume_7z_001_002_parts() {
        let tmp = TempDir::new("multivolume");
        let dest = tmp.path.join("extract");

        let payload: Vec<u8> = (0..32_768).map(|i| ((i * 31 + 7) % 251) as u8).collect();
        let archive_bytes = build_7z_in_memory(vec![
            (
                file_entry("dir/greeting.txt", Some(0o100644)),
                Some(b"konnichiwa multi-volume!"),
            ),
            (
                file_entry("dir/payload.bin", Some(0o100644)),
                Some(&payload),
            ),
        ]);

        // Split raw archive bytes into 2 volumes (.7z.001 and .7z.002)
        let split_at = archive_bytes.len() / 2;
        assert!(split_at > 0 && split_at < archive_bytes.len());
        let part1 = tmp.path.join("voicevox.7z.001");
        let part2 = tmp.path.join("voicevox.7z.002");
        std::fs::write(&part1, &archive_bytes[..split_at]).expect("write .001");
        std::fs::write(&part2, &archive_bytes[split_at..]).expect("write .002");

        assert_eq!(discover_volume_parts(&part1), vec![part1.clone(), part2.clone()]);

        // Verify MultiVolumeReader seek across boundary before extracting
        let mut reader = MultiVolumeReader::open(&[part1.clone(), part2]).expect("open volumes");
        assert_eq!(
            reader.seek(SeekFrom::End(-4)).expect("seek from end"),
            (archive_bytes.len() - 4) as u64
        );
        let mut tail = [0u8; 4];
        reader.read_exact(&mut tail).expect("read tail");
        assert_eq!(&tail, &archive_bytes[archive_bytes.len() - 4..]);

        extract_7z_file_safe(&part1, &dest).expect("multi-volume extraction must succeed");
        assert_eq!(
            std::fs::read(dest.join("dir/greeting.txt")).expect("read greeting"),
            b"konnichiwa multi-volume!"
        );
        assert_eq!(
            std::fs::read(dest.join("dir/payload.bin")).expect("read payload"),
            payload
        );
    }

    #[test]
    fn extract_enforces_max_extracted_bytes_limit_and_marks_security_error() {
        let tmp = TempDir::new("size_limit");
        let dest = tmp.path.join("extract");

        let chunk_a = vec![b'A'; 600];
        let chunk_b = vec![b'B'; 600];
        let archive = build_7z_in_memory(vec![
            (file_entry("part1.bin", Some(0o100644)), Some(&chunk_a)),
            (file_entry("part2.bin", Some(0o100644)), Some(&chunk_b)),
        ]);

        // Cumulative 1200 bytes > 1000-byte cap must fail with SECURITY_REJECTED
        let err = extract_7z_reader_safe_with_limit(Cursor::new(archive.clone()), &dest, 1000)
            .expect_err("must reject archive exceeding size cap");
        assert!(
            is_security_extraction_error(&err),
            "size-limit rejection must be flagged as security error, got: {err}"
        );
        assert!(
            err.contains("maximum allowed size"),
            "unexpected error message: {err}"
        );
        assert!(!dest.join("part2.bin").exists());

        // Exact cap (1200 bytes) must succeed
        let dest_ok = tmp.path.join("extract_ok");
        extract_7z_reader_safe_with_limit(Cursor::new(archive), &dest_ok, 1200)
            .expect("archive within cap must succeed");
        assert_eq!(std::fs::read(dest_ok.join("part2.bin")).unwrap(), chunk_b);
    }

    #[test]
    fn security_errors_are_distinguished_from_corrupt_archive_errors() {
        let tmp = TempDir::new("security_vs_format");
        let dest = tmp.path.join("extract");

        // Path traversal must be classified as security error (never fallback to system 7z)
        let traversal = build_7z_in_memory(vec![(file_entry("../escape.txt", None), Some(b"x"))]);
        let traversal_err = extract_7z_reader_safe(Cursor::new(traversal), &dest)
            .expect_err("traversal must fail");
        assert!(
            is_security_extraction_error(&traversal_err),
            "traversal error must be security-rejected, got: {traversal_err}"
        );

        // Random corrupt bytes must NOT be classified as security error
        let corrupt_err = extract_7z_reader_safe(Cursor::new(b"not a valid 7z archive".to_vec()), &dest)
            .expect_err("corrupt archive must fail");
        assert!(
            !is_security_extraction_error(&corrupt_err),
            "corrupt format error must not be marked security-rejected, got: {corrupt_err}"
        );
    }
}
