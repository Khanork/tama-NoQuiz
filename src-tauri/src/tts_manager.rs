use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "linux")]
use std::os::unix::process::CommandExt;

const VOICEVOX_PORT: u16 = 50021;
const VOICEVOX_VERSION: &str = "0.25.1";
const VOICEVOX_CPU_THREADS_FILE: &str = "cpu_num_threads.txt";
const SBV2_ENV_CACHE_TTL: Duration = Duration::from_secs(60);

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

enum ManagedProcess {
    /// Directly spawned child process whose lifetime we own.
    Child(Child),
    /// Detached process (e.g. macOS `.app` launched via `open -a`).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    DetachedPid(u32),
}

impl ManagedProcess {
    /// Returns the PID if the process is still running, reaping exited children.
    fn alive_pid(&mut self) -> Option<u32> {
        match self {
            ManagedProcess::Child(child) => match child.try_wait() {
                Ok(None) => Some(child.id()),
                Ok(Some(_)) => None,
                Err(_) => None,
            },
            ManagedProcess::DetachedPid(pid) => {
                if is_pid_alive(*pid) {
                    Some(*pid)
                } else {
                    None
                }
            }
        }
    }

    /// Gracefully stop (when supported) and reap the managed process.
    fn stop(self) -> Result<(), String> {
        match self {
            ManagedProcess::Child(mut child) => stop_child(&mut child),
            ManagedProcess::DetachedPid(pid) => kill_pid(pid),
        }
    }
}

fn stop_child(child: &mut Child) -> Result<(), String> {
    // If already exited, try_wait reaps it so no zombie remains.
    if let Ok(Some(_)) = child.try_wait() {
        return Ok(());
    }

    // On Unix, try graceful SIGTERM while the child handle is still unreaped
    // (guarantees the PID has not been reused by another process).
    #[cfg(unix)]
    {
        let pid = child.id();
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(100));
            if let Ok(Some(_)) = child.try_wait() {
                return Ok(());
            }
        }
    }

    // Force terminate using the owned Child handle and always reap with wait().
    let _ = child.kill();
    let _ = child.wait();
    Ok(())
}

fn reap_if_exited(slot: &Mutex<Option<ManagedProcess>>) -> Option<u32> {
    let mut guard = slot.lock().ok()?;
    let pid = match guard.as_mut() {
        Some(proc) => proc.alive_pid(),
        None => return None,
    };
    if pid.is_none() {
        *guard = None;
    }
    pid
}

fn replace_managed_process(slot: &Mutex<Option<ManagedProcess>>, next: Option<ManagedProcess>) {
    let previous = match slot.lock() {
        Ok(mut guard) => std::mem::replace(&mut *guard, next),
        Err(_) => return,
    };
    if let Some(prev) = previous {
        let _ = prev.stop();
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Sbv2EnvProbe {
    python: Option<String>,
    installed: bool,
    has_models: bool,
}

#[derive(Clone, Debug)]
struct CachedSbv2Env {
    probed_at: Instant,
    env: Sbv2EnvProbe,
}

pub struct TTSProcessState {
    voicevox_process: Mutex<Option<ManagedProcess>>,
    voicevox_launched_threads: Mutex<Option<u32>>,
    sbv2_process: Mutex<Option<ManagedProcess>>,
    voicevox_downloading: AtomicBool,
    voicevox_download_cancelled: AtomicBool,
    sbv2_env_cache: Mutex<Option<CachedSbv2Env>>,
}

impl TTSProcessState {
    pub fn new() -> Self {
        Self {
            voicevox_process: Mutex::new(None),
            voicevox_launched_threads: Mutex::new(None),
            sbv2_process: Mutex::new(None),
            voicevox_downloading: AtomicBool::new(false),
            voicevox_download_cancelled: AtomicBool::new(false),
            sbv2_env_cache: Mutex::new(None),
        }
    }
}

fn read_cached_sbv2_env(
    cache: &Mutex<Option<CachedSbv2Env>>,
    now: Instant,
    ttl: Duration,
    force_refresh: bool,
) -> Option<Sbv2EnvProbe> {
    if force_refresh {
        return None;
    }
    let guard = cache.lock().ok()?;
    let cached = guard.as_ref()?;
    if now.saturating_duration_since(cached.probed_at) < ttl {
        Some(cached.env.clone())
    } else {
        None
    }
}

fn store_cached_sbv2_env(
    cache: &Mutex<Option<CachedSbv2Env>>,
    now: Instant,
    env: &Sbv2EnvProbe,
) {
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(CachedSbv2Env {
            probed_at: now,
            env: env.clone(),
        });
    }
}

fn probe_sbv2_env_blocking() -> Sbv2EnvProbe {
    let python = find_python();
    let installed = python
        .as_deref()
        .map(check_sbv2_installed)
        .unwrap_or(false);
    let has_models = sbv2_has_models();
    Sbv2EnvProbe {
        python,
        installed,
        has_models,
    }
}

async fn resolve_sbv2_env(state: &TTSProcessState, force_refresh: bool) -> Result<Sbv2EnvProbe, String> {
    let now = Instant::now();
    if let Some(cached) = read_cached_sbv2_env(
        &state.sbv2_env_cache,
        now,
        SBV2_ENV_CACHE_TTL,
        force_refresh,
    ) {
        return Ok(cached);
    }

    let probed = tokio::task::spawn_blocking(probe_sbv2_env_blocking)
        .await
        .map_err(|e| format!("SBV2 environment probe task failed: {e}"))?;

    store_cached_sbv2_env(&state.sbv2_env_cache, Instant::now(), &probed);
    Ok(probed)
}

// ── Serializable response types ─────────────────────────────────────

#[derive(Clone, Serialize)]
pub struct VoicevoxStatus {
    running: bool,
    installed: bool,
    path: Option<String>,
    pid: Option<u32>,
    managed_by_us: bool,
    can_download: bool,
    platform: String,
    configured_cpu_threads: Option<u32>,
    effective_cpu_threads: u32,
    physical_cpu_cores: u32,
    logical_cpu_cores: u32,
    running_cpu_threads: Option<u32>,
    download: VoicevoxDownloadState,
}

#[derive(Clone, Serialize, Default)]
pub struct VoicevoxDownloadState {
    in_progress: bool,
    progress: u32,
    total_size: u64,
    downloaded_size: u64,
    status: String,
    error: Option<String>,
}

#[derive(Clone, Serialize)]
pub struct SBV2Status {
    running: bool,
    pid: Option<u32>,
    managed_by_us: bool,
    installed: bool,
    python: Option<String>,
    has_models: bool,
    port: u16,
}

/// Kill and reap any TTS processes we launched. Called on app exit.
pub fn shutdown(state: &TTSProcessState) {
    if let Ok(mut guard) = state.voicevox_process.lock() {
        if let Some(mut process) = guard.take() {
            let pid = process.alive_pid();
            log::info!("Shutting down managed VOICEVOX (pid {:?})", pid);
            let _ = process.stop();
        }
    }
    if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
        *guard = None;
    }
    if let Ok(mut guard) = state.sbv2_process.lock() {
        if let Some(mut process) = guard.take() {
            let pid = process.alive_pid();
            log::info!("Shutting down managed SBV2 (pid {:?})", pid);
            let _ = process.stop();
        }
    }
}

// ── Platform helpers ────────────────────────────────────────────────

fn platform_key_for(os: &str, arch: &str) -> String {
    let os_label = match os {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => "unknown",
    };
    let arch_label = match arch {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        _ => "unknown",
    };
    format!("{os_label}-{arch_label}")
}

fn get_platform_key() -> String {
    platform_key_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn engine_dir_name_for(os: &str, arch: &str) -> &'static str {
    match (os, arch) {
        ("macos", "aarch64") => "macos-arm64",
        ("macos", "x86_64") => "macos-x64",
        ("linux", "x86_64") => "linux-cpu-x64",
        ("linux", "aarch64") => "linux-cpu-arm64",
        // VOICEVOX Engine publishes `windows-cpu` (x64, also runnable under Win11 ARM64 emulation).
        ("windows", "x86_64") | ("windows", "aarch64") => "windows-cpu",
        _ => "unknown",
    }
}

fn get_engine_dir_name() -> &'static str {
    engine_dir_name_for(std::env::consts::OS, std::env::consts::ARCH)
}

fn voicevox_executable_name_for(os: &str) -> &'static str {
    if os == "windows" {
        "run.exe"
    } else {
        "run"
    }
}

fn configure_background_command(cmd: &mut Command) -> &mut Command {
    cmd.stdin(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

fn home_dir(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(path) = app.path().home_dir() {
        return Some(path);
    }

    #[cfg(target_os = "windows")]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Walk up from the executable to find the project root (contains package.json).
fn find_project_root() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let mut dir = exe.parent()?;
    for _ in 0..6 {
        if dir.join("package.json").exists() {
            return Some(dir.to_path_buf());
        }
        dir = dir.parent()?;
    }
    None
}

fn voicevox_engine_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to get app data dir: {e}"))?;
    Ok(data_dir.join("engines").join("voicevox"))
}

// ── CPU core detection & VOICEVOX thread configuration ──────────────

pub(crate) fn logical_cpu_cores() -> u32 {
    std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(4)
        .max(1)
}

fn parse_linux_cpuinfo_physical_cores(content: &str) -> Option<u32> {
    let mut pairs: HashSet<(u32, u32)> = HashSet::new();
    let mut physical_ids: HashSet<u32> = HashSet::new();
    let mut cpu_cores_per_socket: Option<u32> = None;

    let mut cur_phys: Option<u32> = None;
    let mut cur_core: Option<u32> = None;

    let flush_block = |phys: &mut Option<u32>,
                       core: &mut Option<u32>,
                       pairs: &mut HashSet<(u32, u32)>,
                       physical_ids: &mut HashSet<u32>| {
        if let Some(p) = *phys {
            physical_ids.insert(p);
        }
        if let Some(c) = *core {
            pairs.insert((phys.unwrap_or(0), c));
        }
        *phys = None;
        *core = None;
    };

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            flush_block(&mut cur_phys, &mut cur_core, &mut pairs, &mut physical_ids);
            continue;
        }
        let Some((key, val)) = trimmed.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let val = val.trim();
        match key {
            "physical id" => {
                if let Ok(n) = val.parse::<u32>() {
                    cur_phys = Some(n);
                }
            }
            "core id" => {
                if let Ok(n) = val.parse::<u32>() {
                    cur_core = Some(n);
                }
            }
            "cpu cores" => {
                if let Ok(n) = val.parse::<u32>() {
                    if n > 0 {
                        cpu_cores_per_socket = Some(n);
                    }
                }
            }
            _ => {}
        }
    }
    flush_block(&mut cur_phys, &mut cur_core, &mut pairs, &mut physical_ids);

    if !pairs.is_empty() {
        return Some(pairs.len() as u32);
    }
    if let Some(cores) = cpu_cores_per_socket {
        let sockets = (physical_ids.len() as u32).max(1);
        return Some(cores.saturating_mul(sockets));
    }
    None
}

#[cfg(target_os = "linux")]
fn detect_linux_sysfs_physical_cores() -> Option<u32> {
    let entries = std::fs::read_dir("/sys/devices/system/cpu").ok()?;
    let mut pairs: HashSet<(u32, u32)> = HashSet::new();

    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        let Some(suffix) = name_str.strip_prefix("cpu") else {
            continue;
        };
        if suffix.is_empty() || !suffix.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }

        let topo = entry.path().join("topology");
        let core_id = std::fs::read_to_string(topo.join("core_id"))
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok());
        let Some(core_id) = core_id else {
            continue;
        };
        let pkg_id = std::fs::read_to_string(topo.join("physical_package_id"))
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .unwrap_or(0);
        pairs.insert((pkg_id, core_id));
    }

    if pairs.is_empty() {
        None
    } else {
        Some(pairs.len() as u32)
    }
}

fn detect_physical_cpu_cores_uncached() -> u32 {
    let logical = logical_cpu_cores();

    let detected: Option<u32> = {
        #[cfg(target_os = "linux")]
        {
            detect_linux_sysfs_physical_cores().or_else(|| {
                std::fs::read_to_string("/proc/cpuinfo")
                    .ok()
                    .and_then(|s| parse_linux_cpuinfo_physical_cores(&s))
            })
        }

        #[cfg(target_os = "macos")]
        {
            Command::new("sysctl")
                .args(["-n", "hw.physicalcpu"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok())
        }

        #[cfg(target_os = "windows")]
        {
            let mut cmd = Command::new("powershell");
            cmd.args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfCores -Sum).Sum",
            ]);
            configure_background_command(&mut cmd);
            cmd.output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse::<u32>().ok())
        }

        #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
        {
            None
        }
    };

    let fallback = if logical >= 2 { logical / 2 } else { 1 };
    detected
        .filter(|&n| n > 0)
        .unwrap_or(fallback)
        .clamp(1, logical)
}

pub(crate) fn detect_physical_cpu_cores() -> u32 {
    static PHYSICAL_CORES: OnceLock<u32> = OnceLock::new();
    *PHYSICAL_CORES.get_or_init(detect_physical_cpu_cores_uncached)
}

fn resolve_voicevox_cpu_threads(
    configured: Option<u32>,
    physical_cores: u32,
    logical_cores: u32,
) -> u32 {
    let max_threads = logical_cores.max(1);
    let default_threads = physical_cores.clamp(1, max_threads);
    match configured {
        Some(n) if n > 0 => n.clamp(1, max_threads),
        _ => default_threads,
    }
}

pub(crate) fn read_cpu_threads_from_file(path: &Path) -> Option<u32> {
    let raw = std::fs::read_to_string(path).ok()?;
    raw.trim().parse::<u32>().ok().filter(|&n| n > 0)
}

pub(crate) fn write_cpu_threads_to_file(path: &Path, threads: Option<u32>) -> Result<(), String> {
    match threads.filter(|&n| n > 0) {
        Some(n) => {
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Failed to create VOICEVOX config dir: {e}"))?;
            }
            std::fs::write(path, n.to_string())
                .map_err(|e| format!("Failed to save VOICEVOX CPU thread setting: {e}"))
        }
        None => match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to clear VOICEVOX CPU thread setting: {e}")),
        },
    }
}

fn voicevox_cpu_threads_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(voicevox_engine_data_dir(app)?.join(VOICEVOX_CPU_THREADS_FILE))
}

fn read_configured_voicevox_cpu_threads(app: &AppHandle) -> Option<u32> {
    let path = voicevox_cpu_threads_file(app).ok()?;
    read_cpu_threads_from_file(&path).map(|n| n.clamp(1, logical_cpu_cores()))
}

fn voicevox_thread_settings(app: &AppHandle) -> (Option<u32>, u32, u32, u32) {
    let logical = logical_cpu_cores();
    let physical = detect_physical_cpu_cores();
    let configured = read_configured_voicevox_cpu_threads(app);
    let effective = resolve_voicevox_cpu_threads(configured, physical, logical);
    (configured, effective, physical, logical)
}

// ── VOICEVOX path discovery ─────────────────────────────────────────

fn candidate_voicevox_paths(
    os: &str,
    engine_dir: &str,
    app_engine_data_dir: Option<&Path>,
    project_root: Option<&Path>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    program_files: Option<&Path>,
) -> Vec<PathBuf> {
    let exe_name = voicevox_executable_name_for(os);
    let mut paths: Vec<PathBuf> = Vec::new();

    // App data directory (downloaded by Tauri app)
    if let Some(data) = app_engine_data_dir {
        paths.push(data.join(engine_dir).join(exe_name));
        paths.push(data.join(exe_name));
    }

    // Project-local engine directory (dev mode)
    if let Some(root) = project_root {
        paths.push(root.join("voicevox-engine").join(engine_dir).join(exe_name));
    }

    match os {
        "macos" => {
            paths.push(PathBuf::from(
                "/Applications/VOICEVOX.app/Contents/MacOS/run",
            ));
            if let Some(h) = home {
                paths.push(h.join("Applications/VOICEVOX.app/Contents/MacOS/run"));
            }
            paths.push(PathBuf::from("/Applications/VOICEVOX.app"));
            if let Some(h) = home {
                paths.push(h.join("Applications/VOICEVOX.app"));
            }
        }
        "linux" => {
            paths.push(PathBuf::from("/usr/share/voicevox/run"));
            paths.push(PathBuf::from("/opt/voicevox/run"));
            if let Some(h) = home {
                paths.push(h.join(".local/share/voicevox/run"));
            }
        }
        "windows" => {
            if let Some(local) = local_app_data {
                paths.push(
                    local
                        .join("Programs")
                        .join("VOICEVOX")
                        .join("vv-engine")
                        .join(exe_name),
                );
                paths.push(local.join("VOICEVOX").join("vv-engine").join(exe_name));
            } else if let Some(h) = home {
                paths.push(
                    h.join("AppData")
                        .join("Local")
                        .join("Programs")
                        .join("VOICEVOX")
                        .join("vv-engine")
                        .join(exe_name),
                );
            }
            if let Some(pf) = program_files {
                paths.push(pf.join("VOICEVOX").join("vv-engine").join(exe_name));
            }
        }
        _ => {}
    }

    paths
}

fn find_voicevox_path(app: &AppHandle) -> Option<PathBuf> {
    let engine_dir = get_engine_dir_name();
    let data_dir = voicevox_engine_data_dir(app).ok();
    let project_root = find_project_root();
    let home = home_dir(app);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let program_files = std::env::var_os("PROGRAMFILES").map(PathBuf::from);

    let paths = candidate_voicevox_paths(
        std::env::consts::OS,
        engine_dir,
        data_dir.as_deref(),
        project_root.as_deref(),
        home.as_deref(),
        local_app_data.as_deref(),
        program_files.as_deref(),
    );

    let found = paths.into_iter().find(|p| p.exists());
    if let Some(ref p) = found {
        log::info!("Found VOICEVOX engine at: {}", p.display());
    }
    found
}

fn is_macos_app_bundle(path: &Path) -> bool {
    cfg!(target_os = "macos")
        && (path.extension().is_some_and(|e| e == "app") || path.to_string_lossy().contains(".app"))
}

fn spawn_voicevox_process(
    voicevox_path: &Path,
    cpu_num_threads: u32,
) -> Result<(Child, bool), String> {
    if is_macos_app_bundle(voicevox_path) {
        let mut cmd = Command::new("open");
        cmd.args([
            "-a",
            &voicevox_path.to_string_lossy(),
            "--args",
            "--no-window",
        ]);
        configure_background_command(&mut cmd);
        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed to launch VOICEVOX: {e}"))?;
        return Ok((child, true));
    }

    let engine_dir = voicevox_path
        .parent()
        .ok_or("Invalid engine path")?
        .to_path_buf();
    let threads_arg = cpu_num_threads.max(1).to_string();

    let mut cmd = Command::new(voicevox_path);
    cmd.args(["--host", "127.0.0.1", "--cpu_num_threads", &threads_arg])
        .env("VV_CPU_NUM_THREADS", &threads_arg)
        .current_dir(&engine_dir);

    #[cfg(target_os = "macos")]
    {
        cmd.env("DYLD_LIBRARY_PATH", &engine_dir);
    }
    #[cfg(target_os = "linux")]
    {
        let ld_path = match std::env::var("LD_LIBRARY_PATH") {
            Ok(existing) if !existing.is_empty() => {
                format!("{}:{}", engine_dir.display(), existing)
            }
            _ => engine_dir.display().to_string(),
        };
        cmd.env("LD_LIBRARY_PATH", ld_path);
    }

    configure_background_command(&mut cmd);
    #[cfg(target_os = "linux")]
    {
        // Ensure VOICEVOX receives SIGTERM if the parent Tama process dies abruptly (e.g. kill -9).
        // Uses Linux ABI constants directly so no extra crate dependency is required.
        const PR_SET_PDEATHSIG: std::ffi::c_int = 1;
        const SIGTERM: std::ffi::c_ulong = 15;
        extern "C" {
            fn prctl(option: std::ffi::c_int, ...) -> std::ffi::c_int;
        }
        // SAFETY: `prctl(PR_SET_PDEATHSIG, SIGTERM)` is async-signal-safe in pre_exec.
        unsafe {
            cmd.pre_exec(|| {
                prctl(
                    PR_SET_PDEATHSIG,
                    SIGTERM,
                    0 as std::ffi::c_ulong,
                    0 as std::ffi::c_ulong,
                    0 as std::ffi::c_ulong,
                );
                Ok(())
            });
        }
    }
    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to launch VOICEVOX: {e}"))?;
    Ok((child, false))
}

async fn wait_for_voicevox_ready(
    app: &AppHandle,
    state: &TTSProcessState,
    launched_via_open: bool,
) -> Result<(), String> {
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(500)).await;

        if is_voicevox_running().await {
            if launched_via_open {
                if let Some(pid) = find_listening_pid_on_port(VOICEVOX_PORT)
                    .or_else(|| find_pid_on_port(VOICEVOX_PORT))
                {
                    replace_managed_process(
                        &state.voicevox_process,
                        Some(ManagedProcess::DetachedPid(pid)),
                    );
                }
            }
            let _ = app.emit("voicevox-status-changed", true);
            return Ok(());
        }

        // Fail fast if a directly managed Child exited unexpectedly.
        if !launched_via_open {
            let exited_status = {
                let mut guard = state.voicevox_process.lock().map_err(|e| e.to_string())?;
                match guard.as_mut() {
                    Some(ManagedProcess::Child(child)) => match child.try_wait() {
                        Ok(Some(status)) => {
                            *guard = None;
                            Some(status)
                        }
                        _ => None,
                    },
                    _ => None,
                }
            };
            if let Some(status) = exited_status {
                return Err(format!(
                    "VOICEVOX process exited unexpectedly during startup ({status})"
                ));
            }
        }
    }

    Err("VOICEVOX launched but did not respond within 30 seconds".to_string())
}

// ── Auto-start on app launch ─────────────────────────────────────────

pub async fn auto_start_voicevox(app: &AppHandle) {
    if is_voicevox_running().await {
        eprintln!("[tama] VOICEVOX already running");
        return;
    }

    let voicevox_path = match find_voicevox_path(app) {
        Some(p) => p,
        None => {
            eprintln!("[tama] VOICEVOX not installed, skipping auto-start");
            return;
        }
    };

    let (_, cpu_threads, _, _) = voicevox_thread_settings(app);
    eprintln!(
        "[tama] Auto-starting VOICEVOX from: {} (--cpu_num_threads={cpu_threads})",
        voicevox_path.display()
    );

    match spawn_voicevox_process(&voicevox_path, cpu_threads) {
        Ok((mut child, launched_via_open)) => {
            let state = app.state::<TTSProcessState>();
            if launched_via_open {
                let _ = child.wait();
                replace_managed_process(&state.voicevox_process, None);
                if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
                    *guard = None;
                }
            } else {
                replace_managed_process(
                    &state.voicevox_process,
                    Some(ManagedProcess::Child(child)),
                );
                if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
                    *guard = Some(cpu_threads);
                }
            }

            match wait_for_voicevox_ready(app, &state, launched_via_open).await {
                Ok(()) => eprintln!("[tama] VOICEVOX auto-started successfully"),
                Err(e) => {
                    if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
                        *guard = None;
                    }
                    eprintln!("[tama] {e}");
                }
            }
        }
        Err(e) => {
            eprintln!("[tama] Failed to auto-start VOICEVOX: {e}");
        }
    }
}

// ── HTTP / process helpers ──────────────────────────────────────────

async fn is_voicevox_running() -> bool {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap_or_default();
    client
        .get(format!("http://127.0.0.1:{VOICEVOX_PORT}/version"))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

async fn is_sbv2_running(port: u16) -> bool {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap_or_default();
    match client
        .get(format!("http://127.0.0.1:{port}/models/info"))
        .send()
        .await
    {
        Ok(r) if r.status().is_success() => {
            // Verify it returns valid JSON (AirPlay on port 5000 returns binary plist)
            r.text()
                .await
                .map(|t| serde_json::from_str::<serde_json::Value>(&t).is_ok())
                .unwrap_or(false)
        }
        _ => false,
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn parse_windows_netstat_pid(output: &str, port: u16, listening_only: bool) -> Option<u32> {
    let port_str = port.to_string();
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 4 || !parts[0].eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local_addr = parts[1];
        let Some((_, addr_port)) = local_addr.rsplit_once(':') else {
            continue;
        };
        if addr_port != port_str {
            continue;
        }
        if listening_only && !parts.iter().any(|p| p.eq_ignore_ascii_case("LISTENING")) {
            continue;
        }
        if let Some(pid) = parts.last().and_then(|p| p.parse::<u32>().ok()) {
            if pid > 0 {
                return Some(pid);
            }
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn parse_linux_ss_pid(output: &str, port: u16) -> Option<u32> {
    let suffix = format!(":{port}");
    for line in output.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 5 {
            continue;
        }
        if !parts[3].ends_with(&suffix) {
            continue;
        }
        if let Some(pos) = line.find("pid=") {
            let digits: String = line[pos + 4..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if let Ok(pid) = digits.parse::<u32>() {
                return Some(pid);
            }
        }
    }
    None
}

fn find_pid_on_port(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("netstat");
        cmd.args(["-ano", "-p", "tcp"]);
        configure_background_command(&mut cmd);
        let output = cmd.output().ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        return parse_windows_netstat_pid(&text, port, false);
    }

    #[cfg(unix)]
    {
        if let Ok(output) = Command::new("lsof")
            .args(["-ti", &format!(":{port}")])
            .output()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(pid) = text.trim().lines().next().and_then(|l| l.parse().ok()) {
                return Some(pid);
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(output) = Command::new("ss").args(["-ltnp"]).output() {
                let text = String::from_utf8_lossy(&output.stdout);
                return parse_linux_ss_pid(&text, port);
            }
        }
        None
    }
}

fn find_listening_pid_on_port(port: u16) -> Option<u32> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("netstat");
        cmd.args(["-ano", "-p", "tcp"]);
        configure_background_command(&mut cmd);
        let output = cmd.output().ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        return parse_windows_netstat_pid(&text, port, true);
    }

    #[cfg(unix)]
    {
        if let Ok(output) = Command::new("lsof")
            .args(["-ti", &format!(":{port}"), "-sTCP:LISTEN"])
            .output()
        {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(pid) = text.trim().lines().next().and_then(|l| l.parse().ok()) {
                return Some(pid);
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(output) = Command::new("ss").args(["-ltnp"]).output() {
                let text = String::from_utf8_lossy(&output.stdout);
                return parse_linux_ss_pid(&text, port);
            }
        }
        None
    }
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("tasklist");
        cmd.args(["/FI", &format!("PID eq {pid}"), "/NH"]);
        configure_background_command(&mut cmd);
        cmd.output()
            .map(|o| {
                let out = String::from_utf8_lossy(&o.stdout);
                out.contains(&pid.to_string())
            })
            .unwrap_or(false)
    }
}

fn kill_pid(pid: u32) -> Result<(), String> {
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .arg(pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("Failed to send SIGTERM: {e}"))?;

        for _ in 0..10 {
            std::thread::sleep(Duration::from_millis(500));
            if !is_pid_alive(pid) {
                return Ok(());
            }
        }

        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"]);
        configure_background_command(&mut cmd);
        let _ = cmd
            .status()
            .map_err(|e| format!("Failed to terminate PID {pid}: {e}"))?;
        Ok(())
    }
}

fn find_7z() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("where");
        cmd.arg("7z");
        configure_background_command(&mut cmd);
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if !path.is_empty() {
                    return Some(path);
                }
            }
        }
        let mut candidates = vec![
            PathBuf::from(r"C:\Program Files\7-Zip\7z.exe"),
            PathBuf::from(r"C:\Program Files (x86)\7-Zip\7z.exe"),
        ];
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            candidates.push(
                PathBuf::from(local)
                    .join("Programs")
                    .join("7-Zip")
                    .join("7z.exe"),
            );
        }
        for p in candidates {
            if p.exists() {
                return Some(p.to_string_lossy().to_string());
            }
        }
        None
    }

    #[cfg(not(target_os = "windows"))]
    {
        for bin in ["7z", "7zz", "7za"] {
            if let Ok(output) = Command::new("which").arg(bin).output() {
                if output.status.success() {
                    let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                    if !path.is_empty() {
                        return Some(path);
                    }
                }
            }
        }
        let common_paths = [
            "/opt/homebrew/bin/7z",
            "/opt/homebrew/bin/7zz",
            "/usr/local/bin/7z",
            "/usr/bin/7z",
            "/usr/bin/7za",
        ];
        for p in &common_paths {
            if Path::new(p).exists() {
                return Some(p.to_string());
            }
        }
        None
    }
}

// ── SBV2 path helpers ───────────────────────────────────────────────

fn find_python() -> Option<String> {
    if let Some(root) = find_project_root() {
        #[cfg(target_os = "windows")]
        let venv_candidates = [root.join(".venv").join("Scripts").join("python.exe")];
        #[cfg(not(target_os = "windows"))]
        let venv_candidates = [
            root.join(".venv").join("bin").join("python3"),
            root.join(".venv").join("bin").join("python"),
        ];

        for venv_py in venv_candidates {
            if venv_py.exists() {
                return Some(venv_py.to_string_lossy().to_string());
            }
        }
    }

    #[cfg(target_os = "windows")]
    let candidates = ["python", "python3"];
    #[cfg(not(target_os = "windows"))]
    let candidates = ["python3", "python"];

    for cmd_name in candidates {
        let mut cmd = Command::new(cmd_name);
        cmd.arg("--version");
        configure_background_command(&mut cmd);
        if let Ok(output) = cmd.output() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let stderr = String::from_utf8_lossy(&output.stderr);
            if output.status.success()
                && (stdout.contains("Python 3") || stderr.contains("Python 3"))
            {
                return Some(cmd_name.to_string());
            }
        }
    }
    None
}

fn check_sbv2_installed(python: &str) -> bool {
    let mut cmd = Command::new(python);
    cmd.args(["-c", "import style_bert_vits2"]);
    configure_background_command(&mut cmd);
    cmd.output().map(|o| o.status.success()).unwrap_or(false)
}

fn sbv2_has_models() -> bool {
    let models_dir = find_project_root()
        .map(|r| r.join("sbv2-models"))
        .unwrap_or_else(|| PathBuf::from("sbv2-models"));
    if let Ok(entries) = std::fs::read_dir(&models_dir) {
        return entries
            .filter_map(|e| e.ok())
            .any(|e| e.file_type().map(|ft| ft.is_dir()).unwrap_or(false));
    }
    false
}

fn sbv2_server_path() -> Option<PathBuf> {
    find_project_root().map(|r| r.join("server").join("sbv2_api.py"))
}

fn sbv2_models_path() -> Option<PathBuf> {
    find_project_root().map(|r| r.join("sbv2-models"))
}

// ── VOICEVOX Commands ───────────────────────────────────────────────

#[tauri::command]
pub async fn voicevox_status(
    app: AppHandle,
    state: State<'_, TTSProcessState>,
) -> Result<VoicevoxStatus, String> {
    let running = is_voicevox_running().await;
    let path = find_voicevox_path(&app);
    let managed_pid = reap_if_exited(&state.voicevox_process);
    if managed_pid.is_none() {
        if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
            *guard = None;
        }
    }
    let pid = match managed_pid {
        Some(p) => Some(p),
        None if running => tokio::task::spawn_blocking(|| find_pid_on_port(VOICEVOX_PORT))
            .await
            .unwrap_or(None),
        None => None,
    };
    let managed = managed_pid.is_some();
    let can_download = get_engine_dir_name() != "unknown";
    let is_downloading = state.voicevox_downloading.load(Ordering::Relaxed);
    let (configured_cpu_threads, effective_cpu_threads, physical_cpu_cores, logical_cpu_cores) =
        voicevox_thread_settings(&app);
    let running_cpu_threads = if managed && running {
        state
            .voicevox_launched_threads
            .lock()
            .ok()
            .and_then(|g| *g)
    } else {
        None
    };

    Ok(VoicevoxStatus {
        running,
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        pid,
        managed_by_us: managed,
        can_download,
        platform: get_platform_key(),
        configured_cpu_threads,
        effective_cpu_threads,
        physical_cpu_cores,
        logical_cpu_cores,
        running_cpu_threads,
        download: VoicevoxDownloadState {
            in_progress: is_downloading,
            status: if is_downloading {
                "downloading".to_string()
            } else {
                "idle".to_string()
            },
            ..Default::default()
        },
    })
}

#[tauri::command]
pub async fn start_voicevox(
    app: AppHandle,
    state: State<'_, TTSProcessState>,
) -> Result<(), String> {
    if is_voicevox_running().await {
        return Ok(());
    }

    let voicevox_path =
        find_voicevox_path(&app).ok_or("VOICEVOX not found. Use download_voicevox to install.")?;
    let (_, cpu_threads, _, _) = voicevox_thread_settings(&app);

    log::info!(
        "Starting VOICEVOX from: {} (--cpu_num_threads={cpu_threads})",
        voicevox_path.display()
    );

    let (mut child, launched_via_open) = spawn_voicevox_process(&voicevox_path, cpu_threads)?;
    if launched_via_open {
        let _ = child.wait();
        replace_managed_process(&state.voicevox_process, None);
        if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
            *guard = None;
        }
    } else {
        replace_managed_process(&state.voicevox_process, Some(ManagedProcess::Child(child)));
        if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
            *guard = Some(cpu_threads);
        }
    }

    if let Err(err) = wait_for_voicevox_ready(&app, &state, launched_via_open).await {
        if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
            *guard = None;
        }
        return Err(err);
    }
    log::info!("VOICEVOX started successfully (--cpu_num_threads={cpu_threads})");
    Ok(())
}

#[tauri::command]
pub async fn stop_voicevox(
    app: AppHandle,
    state: State<'_, TTSProcessState>,
) -> Result<(), String> {
    let process = state
        .voicevox_process
        .lock()
        .map_err(|e| e.to_string())?
        .take();
    if let Ok(mut guard) = state.voicevox_launched_threads.lock() {
        *guard = None;
    }
    if let Some(process) = process {
        tokio::task::spawn_blocking(move || process.stop())
            .await
            .map_err(|e| format!("Task error: {e}"))??;
    }

    log::info!("VOICEVOX stopped");
    let _ = app.emit("voicevox-status-changed", false);
    Ok(())
}

#[tauri::command]
pub async fn set_voicevox_cpu_threads(
    app: AppHandle,
    state: State<'_, TTSProcessState>,
    threads: Option<u32>,
    restart_if_running: Option<bool>,
) -> Result<VoicevoxStatus, String> {
    let logical = logical_cpu_cores();
    let normalized = threads.filter(|&n| n > 0).map(|n| n.clamp(1, logical));
    let config_path = voicevox_cpu_threads_file(&app)?;
    write_cpu_threads_to_file(&config_path, normalized)?;

    let (_, effective, _, _) = voicevox_thread_settings(&app);
    let managed_running =
        reap_if_exited(&state.voicevox_process).is_some() && is_voicevox_running().await;
    let launched_threads = state
        .voicevox_launched_threads
        .lock()
        .ok()
        .and_then(|g| *g);

    if restart_if_running.unwrap_or(false) && managed_running && launched_threads != Some(effective)
    {
        stop_voicevox(app.clone(), state.clone()).await?;
        start_voicevox(app.clone(), state.clone()).await?;
    }

    voicevox_status(app, state).await
}

/// Official SHA-256 digests for VOICEVOX Engine `0.25.1` `.7z.001` archives,
/// sourced from the GitHub Releases API `digest` field on `VOICEVOX/voicevox_engine`
/// release tag `0.25.1` (and independently cross-checked on `linux-cpu-x64`).
/// Returns `None` for any platform/release whose digest has not been verified so
/// the downloader refuses silent unverified downloads and alerts the user.
fn expected_voicevox_sha256(engine_dir: &str) -> Option<&'static str> {
    if VOICEVOX_VERSION != "0.25.1" {
        return None;
    }
    match engine_dir {
        "linux-cpu-x64" => {
            Some("68751f580e02f8e07f2d3beee32270e3bbb920e13d8ed2d8086fa751a637101f")
        }
        "linux-cpu-arm64" => {
            Some("5667db38502c0b358d1004d82440959cca929314dc091d5b7f0223c1fd636b52")
        }
        "macos-arm64" => {
            Some("696001089f108544945d548faeaa78651b4b2c6e58ce02ba930351cd99f8f15c")
        }
        "windows-cpu" => {
            Some("00ca20faca2e8e5adadfb2ea76ecfb0e6133385f1db1440e334a57925a9ec56a")
        }
        _ => None,
    }
}

#[tauri::command]
pub fn cancel_voicevox_download(state: State<'_, TTSProcessState>) -> Result<(), String> {
    if state.voicevox_downloading.load(Ordering::Relaxed) {
        state
            .voicevox_download_cancelled
            .store(true, Ordering::SeqCst);
        log::info!("Requested cancellation of VOICEVOX download");
    }
    Ok(())
}

#[tauri::command]
pub async fn download_voicevox(
    app: AppHandle,
    state: State<'_, TTSProcessState>,
    allow_unverified: Option<bool>,
) -> Result<(), String> {
    if find_voicevox_path(&app).is_some() {
        return Ok(());
    }

    if state
        .voicevox_downloading
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::Relaxed)
        .is_err()
    {
        return Err("Download already in progress".to_string());
    }

    state
        .voicevox_download_cancelled
        .store(false, Ordering::SeqCst);
    let result =
        download_voicevox_inner(&app, &state, allow_unverified.unwrap_or(false)).await;
    state.voicevox_downloading.store(false, Ordering::Relaxed);
    state
        .voicevox_download_cancelled
        .store(false, Ordering::SeqCst);

    if let Err(ref err) = result {
        let is_cancel = err.eq_ignore_ascii_case("Download cancelled");
        let _ = app.emit(
            "voicevox-download-progress",
            VoicevoxDownloadState {
                in_progress: false,
                status: if is_cancel {
                    "cancelled".to_string()
                } else {
                    "error".to_string()
                },
                error: if is_cancel { None } else { Some(err.clone()) },
                ..Default::default()
            },
        );
    }

    result
}

async fn download_voicevox_inner(
    app: &AppHandle,
    state: &TTSProcessState,
    allow_unverified: bool,
) -> Result<(), String> {
    let engine_dir = get_engine_dir_name();
    if engine_dir == "unknown" {
        return Err(format!("Unsupported platform: {}", get_platform_key()));
    }

    let expected_sha256 = expected_voicevox_sha256(engine_dir);
    if expected_sha256.is_none() && !allow_unverified {
        return Err(format!(
            "UNVERIFIED_SHA256: No verified SHA-256 checksum is pinned for VOICEVOX {VOICEVOX_VERSION} ({engine_dir}). Confirm explicitly to proceed without checksum verification."
        ));
    }

    let download_url = format!(
        "https://github.com/VOICEVOX/voicevox_engine/releases/download/{VOICEVOX_VERSION}/voicevox_engine-{engine_dir}-{VOICEVOX_VERSION}.7z.001"
    );

    let dest_dir = voicevox_engine_data_dir(app)?;
    tokio::fs::create_dir_all(&dest_dir)
        .await
        .map_err(|e| format!("Failed to create dir: {e}"))?;

    let archive_path = dest_dir.join("voicevox_engine.7z.001");

    // Emit starting
    let _ = app.emit(
        "voicevox-download-progress",
        VoicevoxDownloadState {
            in_progress: true,
            status: "downloading".to_string(),
            ..Default::default()
        },
    );

    log::info!("Downloading VOICEVOX from {download_url}");

    crate::downloads::download_verified_file(
        &download_url,
        &archive_path,
        expected_sha256,
        allow_unverified,
        &state.voicevox_download_cancelled,
        |downloaded, total, percent| {
            let _ = app.emit(
                "voicevox-download-progress",
                VoicevoxDownloadState {
                    in_progress: true,
                    progress: percent,
                    total_size: total,
                    downloaded_size: downloaded,
                    status: "downloading".to_string(),
                    error: None,
                },
            );
        },
    )
    .await?;

    // Extract with pure-Rust sevenz-rust2 first; keep system 7z as explicit fallback.
    let _ = app.emit(
        "voicevox-download-progress",
        VoicevoxDownloadState {
            in_progress: true,
            progress: 100,
            status: "extracting".to_string(),
            ..Default::default()
        },
    );

    log::info!("Extracting VOICEVOX archive with sevenz-rust2...");

    let dest_dir_clone = dest_dir.clone();
    let archive_clone = archive_path.clone();
    let extract_result = tokio::task::spawn_blocking(move || {
        match crate::downloads::extract_7z_file_safe(&archive_clone, &dest_dir_clone) {
            Ok(()) => Ok(()),
            Err(rust_err) => {
                if crate::downloads::is_security_extraction_error(&rust_err) {
                    log::error!(
                        "Refusing system 7z fallback after security rejection: {rust_err}"
                    );
                    return Err(rust_err);
                }
                log::warn!(
                    "sevenz-rust2 extraction failed ({rust_err}); attempting system 7z fallback"
                );
                let Some(seven_zip) = find_7z() else {
                    return Err(format!(
                        "Extraction failed ({rust_err}), and system 7z fallback is not installed."
                    ));
                };
                let mut cmd = Command::new(&seven_zip);
                cmd.args([
                    "x",
                    &archive_clone.to_string_lossy(),
                    &format!("-o{}", dest_dir_clone.to_string_lossy()),
                    "-y",
                ]);
                configure_background_command(&mut cmd);
                let status = cmd
                    .output()
                    .map_err(|e| format!("7z fallback extraction failed: {e}"))?;

                if !status.status.success() {
                    let stderr = String::from_utf8_lossy(&status.stderr);
                    return Err(format!("7z fallback extraction failed: {stderr}"));
                }
                Ok(())
            }
        }
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?;

    // Clean up archive even if extraction failed so 1.7 GiB is not left orphaned.
    let _ = tokio::fs::remove_file(&archive_path).await;
    extract_result?;

    let _ = app.emit(
        "voicevox-download-progress",
        VoicevoxDownloadState {
            in_progress: false,
            progress: 100,
            status: "complete".to_string(),
            ..Default::default()
        },
    );

    log::info!("VOICEVOX engine downloaded, verified, and extracted");
    Ok(())
}

// ── SBV2 Commands ───────────────────────────────────────────────────

#[tauri::command]
pub async fn sbv2_status(
    port: Option<u16>,
    force_refresh: Option<bool>,
    state: State<'_, TTSProcessState>,
) -> Result<SBV2Status, String> {
    let port = port.unwrap_or(5001);
    let running = is_sbv2_running(port).await;
    let managed_pid = reap_if_exited(&state.sbv2_process);
    let pid = match managed_pid {
        Some(p) => Some(p),
        None if running => tokio::task::spawn_blocking(move || find_listening_pid_on_port(port))
            .await
            .unwrap_or(None),
        None => None,
    };
    let env = resolve_sbv2_env(&state, force_refresh.unwrap_or(false)).await?;
    let managed = managed_pid.is_some();

    Ok(SBV2Status {
        running,
        pid,
        managed_by_us: managed,
        installed: env.installed,
        python: env.python,
        has_models: env.has_models,
        port,
    })
}

#[tauri::command]
pub async fn start_sbv2(
    port: Option<u16>,
    state: State<'_, TTSProcessState>,
) -> Result<(), String> {
    let port = port.unwrap_or(5001);

    if is_sbv2_running(port).await {
        return Ok(());
    }

    let env = resolve_sbv2_env(&state, true).await?;
    let python = env.python.ok_or(
        "Python 3 not found. Install a Python 3 venv: python3 -m venv .venv && source .venv/bin/activate",
    )?;

    if !env.installed {
        return Err(
            "style_bert_vits2 not installed. Run: pip install style-bert-vits2 fastapi uvicorn"
                .to_string(),
        );
    }

    let server_path = sbv2_server_path().ok_or("Cannot find server/sbv2_api.py")?;
    let models_path = sbv2_models_path().ok_or("Cannot find sbv2-models/")?;

    if !env.has_models {
        return Err("No voice models found in sbv2-models/".to_string());
    }

    log::info!("Starting SBV2 with {} on port {port}", python);

    let mut cmd = Command::new(&python);
    cmd.args([
        server_path.to_string_lossy().as_ref(),
        "--port",
        &port.to_string(),
        "--models",
        models_path.to_string_lossy().as_ref(),
    ])
    .env("CMAKE_POLICY_VERSION_MINIMUM", "3.5");
    configure_background_command(&mut cmd);

    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start SBV2: {e}"))?;

    replace_managed_process(&state.sbv2_process, Some(ManagedProcess::Child(child)));

    // Wait for SBV2 to respond (model loading can take 30-120s)
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        if is_sbv2_running(port).await {
            log::info!("SBV2 started on port {port}");
            return Ok(());
        }

        let exited_status = {
            let mut guard = state.sbv2_process.lock().map_err(|e| e.to_string())?;
            match guard.as_mut() {
                Some(ManagedProcess::Child(child)) => match child.try_wait() {
                    Ok(Some(status)) => {
                        *guard = None;
                        Some(status)
                    }
                    _ => None,
                },
                _ => None,
            }
        };
        if let Some(status) = exited_status {
            return Err(format!(
                "SBV2 process exited unexpectedly during startup ({status})"
            ));
        }
    }

    Err("SBV2 launched but did not respond within 2 minutes. Model loading may still be in progress.".to_string())
}

#[tauri::command]
pub async fn stop_sbv2(port: Option<u16>, state: State<'_, TTSProcessState>) -> Result<(), String> {
    let port = port.unwrap_or(5001);

    let process = state.sbv2_process.lock().map_err(|e| e.to_string())?.take();
    if let Some(process) = process {
        tokio::task::spawn_blocking(move || process.stop())
            .await
            .map_err(|e| format!("Task error: {e}"))??;
    }

    log::info!("SBV2 stopped on port {port}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platform_helpers_support_windows_macos_and_linux() {
        assert_eq!(platform_key_for("windows", "x86_64"), "windows-x64");
        assert_eq!(platform_key_for("windows", "aarch64"), "windows-arm64");
        assert_eq!(platform_key_for("macos", "aarch64"), "darwin-arm64");
        assert_eq!(platform_key_for("linux", "x86_64"), "linux-x64");

        assert_eq!(engine_dir_name_for("windows", "x86_64"), "windows-cpu");
        assert_eq!(engine_dir_name_for("windows", "aarch64"), "windows-cpu");
        assert_eq!(engine_dir_name_for("macos", "aarch64"), "macos-arm64");
        assert_eq!(engine_dir_name_for("linux", "x86_64"), "linux-cpu-x64");
        assert_eq!(voicevox_executable_name_for("windows"), "run.exe");
        assert_eq!(voicevox_executable_name_for("linux"), "run");
    }

    #[test]
    fn candidate_voicevox_paths_for_windows_use_run_exe_and_no_hardcoded_dev_path() {
        let data = Path::new("/data/engines/voicevox");
        let home = Path::new("/Users/test");
        let local = Path::new("/Users/test/AppData/Local");
        let pf = Path::new("/Program Files");

        let paths = candidate_voicevox_paths(
            "windows",
            "windows-cpu",
            Some(data),
            None,
            Some(home),
            Some(local),
            Some(pf),
        );

        assert!(paths
            .iter()
            .any(|p| p.ends_with("windows-cpu/run.exe") || p.ends_with("windows-cpu\\run.exe")));
        assert!(paths.iter().any(|p| {
            p.to_string_lossy().contains("VOICEVOX") && p.to_string_lossy().ends_with("run.exe")
        }));
        assert!(paths.iter().all(|p| !p
            .to_string_lossy()
            .contains("Documents/GitHub/tama-desktop")));
    }

    #[test]
    fn parse_windows_netstat_matches_ipv4_and_ipv6_ports() {
        let sample = r#"
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1120
  TCP    127.0.0.1:50021        0.0.0.0:0              LISTENING       8432
  TCP    127.0.0.1:50021        127.0.0.1:51234        ESTABLISHED     9999
  TCP    [::1]:5001             [::]:0                 LISTENING       4567
"#;
        assert_eq!(parse_windows_netstat_pid(sample, 50021, true), Some(8432));
        assert_eq!(parse_windows_netstat_pid(sample, 5001, true), Some(4567));
        assert_eq!(parse_windows_netstat_pid(sample, 5002, true), None);
        assert_eq!(parse_windows_netstat_pid(sample, 50021, false), Some(8432));
    }

    #[cfg(unix)]
    #[test]
    fn managed_child_shutdown_kills_and_reaps_without_zombie() {
        let child = Command::new("sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();

        let state = TTSProcessState::new();
        replace_managed_process(&state.voicevox_process, Some(ManagedProcess::Child(child)));
        assert_eq!(reap_if_exited(&state.voicevox_process), Some(pid));

        shutdown(&state);

        assert_eq!(reap_if_exited(&state.voicevox_process), None);
        assert!(
            !is_pid_alive(pid),
            "managed child process {pid} should be terminated and reaped"
        );
    }

    #[test]
    fn sbv2_env_cache_reuses_within_ttl_and_respects_expiry_and_force_refresh() {
        let cache = Mutex::new(None);
        let t0 = Instant::now();
        let ttl = Duration::from_secs(60);

        let initial = Sbv2EnvProbe {
            python: Some("python3".to_string()),
            installed: false,
            has_models: false,
        };
        assert_eq!(read_cached_sbv2_env(&cache, t0, ttl, false), None);

        store_cached_sbv2_env(&cache, t0, &initial);
        assert_eq!(
            read_cached_sbv2_env(&cache, t0 + Duration::from_secs(30), ttl, false),
            Some(initial.clone())
        );
        // Force refresh bypasses warm cache.
        assert_eq!(
            read_cached_sbv2_env(&cache, t0 + Duration::from_secs(5), ttl, true),
            None
        );
        // Expired cache triggers re-probe.
        assert_eq!(
            read_cached_sbv2_env(&cache, t0 + Duration::from_secs(61), ttl, false),
            None
        );
    }

    #[test]
    fn pinned_voicevox_sha256_covers_verified_platforms_and_rejects_unknown() {
        for dir in ["linux-cpu-x64", "linux-cpu-arm64", "macos-arm64", "windows-cpu"] {
            let hash = expected_voicevox_sha256(dir).expect("verified platform must pin sha256");
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
        }
        assert_eq!(expected_voicevox_sha256("macos-x64"), None);
        assert_eq!(expected_voicevox_sha256("unknown"), None);
    }

    #[test]
    fn resolve_voicevox_cpu_threads_defaults_to_physical_cores_and_clamps_overrides() {
        // Auto (None or Some(0)) uses physical cores
        assert_eq!(resolve_voicevox_cpu_threads(None, 4, 8), 4);
        assert_eq!(resolve_voicevox_cpu_threads(Some(0), 4, 8), 4);
        // Valid explicit overrides
        assert_eq!(resolve_voicevox_cpu_threads(Some(2), 4, 8), 2);
        assert_eq!(resolve_voicevox_cpu_threads(Some(6), 4, 8), 6);
        assert_eq!(resolve_voicevox_cpu_threads(Some(8), 4, 8), 8);
        // Out-of-bounds overrides clamp to logical cores
        assert_eq!(resolve_voicevox_cpu_threads(Some(32), 4, 8), 8);
        // Degenerate inputs stay safe (>= 1)
        assert_eq!(resolve_voicevox_cpu_threads(None, 0, 8), 1);
        assert_eq!(resolve_voicevox_cpu_threads(None, 12, 8), 8);
    }

    #[test]
    fn parse_linux_cpuinfo_counts_unique_physical_cores() {
        let ryzen_4c_8t = r#"
processor	: 0
physical id	: 0
core id		: 0
cpu cores	: 4

processor	: 1
physical id	: 0
core id		: 1
cpu cores	: 4

processor	: 2
physical id	: 0
core id		: 2
cpu cores	: 4

processor	: 3
physical id	: 0
core id		: 3
cpu cores	: 4

processor	: 4
physical id	: 0
core id		: 0
cpu cores	: 4

processor	: 5
physical id	: 0
core id		: 1
cpu cores	: 4
"#;
        assert_eq!(parse_linux_cpuinfo_physical_cores(ryzen_4c_8t), Some(4));

        // Dual-socket with identical core ids on each socket
        let dual_socket = r#"
processor	: 0
physical id	: 0
core id		: 0

processor	: 1
physical id	: 1
core id		: 0
"#;
        assert_eq!(parse_linux_cpuinfo_physical_cores(dual_socket), Some(2));
    }

    #[test]
    fn cpu_threads_file_roundtrip_and_clear() {
        let dir = std::env::temp_dir().join(format!(
            "tama-vv-threads-test-{}",
            std::process::id()
        ));
        let path = dir.join("cpu_num_threads.txt");

        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(read_cpu_threads_from_file(&path), None);

        write_cpu_threads_to_file(&path, Some(4)).expect("write 4");
        assert_eq!(read_cpu_threads_from_file(&path), Some(4));

        write_cpu_threads_to_file(&path, Some(0)).expect("0 clears to auto");
        assert_eq!(read_cpu_threads_from_file(&path), None);

        write_cpu_threads_to_file(&path, Some(2)).expect("write 2");
        assert_eq!(read_cpu_threads_from_file(&path), Some(2));

        write_cpu_threads_to_file(&path, None).expect("None clears to auto");
        assert_eq!(read_cpu_threads_from_file(&path), None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn detected_physical_cpu_cores_is_within_logical_bounds() {
        let logical = logical_cpu_cores();
        let physical = detect_physical_cpu_cores();
        assert!(physical >= 1);
        assert!(physical <= logical);
    }
}
