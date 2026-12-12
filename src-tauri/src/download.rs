use anyhow::Result;
use futures_util::StreamExt;
use reqwest::header::{ACCEPT_ENCODING, CONTENT_RANGE, CONTENT_TYPE, RANGE, RETRY_AFTER};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::AsyncWriteExt;
use tokio::sync::Mutex;

const MAX_ACTIVE_DOWNLOADS: usize = 2;
const MAX_DOWNLOAD_ATTEMPTS: usize = 5;
const MAX_RATE_LIMIT_RETRIES: usize = 2;
const MAX_TOTAL_CHUNKS: usize = 512;
const FALLBACK_AFTER_FAILURES: usize = 2;
const FALLBACK_CHUNK_SIZE: u64 = 32 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const READ_TIMEOUT: Duration = Duration::from_secs(60);
const HTML_SNIFF_BYTES: usize = 512;
const HTML_INSPECT_LIMIT: usize = 64 * 1024;
const MAX_FILENAME_UTF8_BYTES: usize = 180;
#[cfg(target_os = "windows")]
const WINDOWS_SAFE_PATH_UTF16_LEN: usize = 235;
const VKOMIC_USER_AGENT: &str = concat!(
    "Vkomic/",
    env!("CARGO_PKG_VERSION"),
    " (+https://github.com/G-kylexy/vkomic)"
);

/// Structured download failure so the worker knows whether to retry and the UI
/// can explain clearly why a download stopped instead of showing a blank error.
#[derive(Debug)]
enum DownloadFailure {
    /// VK file storage answered with a 5xx server error (often an instant 504
    /// "temporarily unavailable" page for older uploads).
    StorageUnavailable(StatusCode),
    /// VK answered with its "file unavailable or deleted" HTML page.
    FileDeleted,
    /// VK rate-limited or returned an anti-bot check page (`challenge.html`,
    /// HTTP 429, HTTP 418).
    RateLimited {
        status: Option<StatusCode>,
        retry_after: Option<Duration>,
        is_challenge: bool,
    },
    /// VK returned HTTP 403/404/410 (often an expired signed link or missing file).
    LinkExpired(StatusCode),
    /// Unexpected non-2xx HTTP status.
    HttpStatus(StatusCode),
    /// Local filesystem error (path/name/permission/disk).
    FileSystem { message: String, retryable: bool },
    /// Transport, timeout, or truncated stream failure.
    Network(String),
}

impl DownloadFailure {
    fn reason(&self) -> &'static str {
        match self {
            Self::StorageUnavailable(_) => "vk_unavailable",
            Self::FileDeleted => "vk_deleted",
            Self::RateLimited { .. } => "vk_rate_limited",
            Self::LinkExpired(_) => "vk_link_expired",
            Self::HttpStatus(_) => "http_error",
            Self::FileSystem { .. } => "fs_error",
            Self::Network(_) => "network_error",
        }
    }

    fn is_retryable(&self) -> bool {
        match self {
            Self::StorageUnavailable(_)
            | Self::FileDeleted
            | Self::LinkExpired(_)
            | Self::HttpStatus(_) => false,
            Self::RateLimited { is_challenge, .. } => !is_challenge,
            Self::FileSystem { retryable, .. } => *retryable,
            Self::Network(_) => true,
        }
    }

    fn counts_toward_chunk_fallback(&self) -> bool {
        matches!(self, Self::Network(_))
    }

    fn retry_delay(&self, attempt: usize) -> Duration {
        if let Self::RateLimited {
            retry_after: Some(delay),
            ..
        } = self
        {
            return (*delay).clamp(Duration::from_secs(1), Duration::from_secs(15));
        }
        let secs = 1u64 << attempt.saturating_sub(1).min(3); // 1s, 2s, 4s, 8s
        Duration::from_secs(secs)
    }
}

impl std::fmt::Display for DownloadFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::StorageUnavailable(status) => {
                write!(f, "VK storage returned HTTP {status} for this file")
            }
            Self::FileDeleted => write!(f, "VK returned a web page instead of the file"),
            Self::RateLimited {
                status: Some(status),
                ..
            } => write!(f, "VK rate-limited this download (HTTP {status})"),
            Self::RateLimited { .. } => {
                write!(f, "VK returned a rate-limit verification page")
            }
            Self::LinkExpired(status) => {
                write!(f, "VK rejected the download link (HTTP {status})")
            }
            Self::HttpStatus(status) => {
                write!(f, "VK returned HTTP {status}")
            }
            Self::FileSystem { message, .. } => write!(f, "Local file error: {message}"),
            Self::Network(message) => write!(f, "Network error: {message}"),
        }
    }
}

impl std::error::Error for DownloadFailure {}

// Anyone can post on the VK board: refuse types that run when opened, so an
// attachment like "Tome 5.pdf" with ext "exe" cannot land in the library.
#[rustfmt::skip]
const BLOCKED_EXTENSIONS: &[&str] = &[
    "app", "application", "appimage", "appref-ms", "apk", "bat", "cmd", "com", "command", "cpl",
    "deb", "desktop", "dll", "dmg", "exe", "gadget", "hta", "inf", "jar", "js", "jse", "lnk",
    "msc", "msi", "msp", "pif", "pkg", "ps1", "psm1", "reg", "rpm", "run", "scf", "scr", "sh",
    "sys", "url", "vbe", "vbs", "wsf", "wsh",
];

// Windows forbids creating files or folders with these device names (with or
// without extensions, e.g. `CON.pdf` or `aux.1.cbz`).
const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

fn is_windows_reserved_name(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or("").trim();
    WINDOWS_RESERVED_NAMES.contains(&base.to_ascii_lowercase().as_str())
}

fn fnv1a_32(input: &str) -> u32 {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in input.as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    hash
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn truncate_utf16_prefix(s: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    let mut end = 0usize;
    for (idx, ch) in s.char_indices() {
        let ch_units = ch.len_utf16();
        if units + ch_units > max_units {
            break;
        }
        units += ch_units;
        end = idx + ch.len_utf8();
    }
    &s[..end]
}

fn shorten_file_name(cleaned: &str, original: &str, max_utf8_bytes: usize, max_utf16_units: usize) -> String {
    let utf16_len: usize = cleaned.encode_utf16().count();
    if cleaned.len() <= max_utf8_bytes && utf16_len <= max_utf16_units {
        return cleaned.to_string();
    }

    let (stem, dotted_ext) = match cleaned.rfind('.') {
        Some(dot) if dot > 0 && dot < cleaned.len() - 1 => {
            let ext = &cleaned[dot..];
            // Only keep reasonable extensions (<= 16 bytes) intact.
            if ext.len() <= 16 {
                (&cleaned[..dot], ext)
            } else {
                (cleaned, "")
            }
        }
        _ => (cleaned, ""),
    };

    let hash_suffix = format!("_{:08x}", fnv1a_32(original));
    let overhead_bytes = hash_suffix.len() + dotted_ext.len();
    let overhead_utf16 = hash_suffix.encode_utf16().count() + dotted_ext.encode_utf16().count();

    let budget_bytes = max_utf8_bytes.saturating_sub(overhead_bytes).max(8);
    let budget_utf16 = max_utf16_units.saturating_sub(overhead_utf16).max(8);

    let prefix_by_utf8 = truncate_utf8_prefix(stem, budget_bytes);
    let prefix = truncate_utf16_prefix(prefix_by_utf8, budget_utf16)
        .trim_end_matches(['.', ' ', '-', '_']);
    let prefix = if prefix.is_empty() { "file" } else { prefix };

    format!("{prefix}{hash_suffix}{dotted_ext}")
}

/// Make a VK-supplied title safe to use as a file name inside the download folder.
fn sanitize_file_name(file_name: &str) -> Result<String> {
    let cleaned: String = file_name
        .chars()
        .map(|c| {
            if c.is_control() || "<>:\"/\\|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    // Windows drops trailing dots and spaces, which would turn "x.pdf.exe." into
    // an executable; this also reduces "." and ".." to an empty name.
    let cleaned = cleaned.trim_end_matches(['.', ' ']).trim_start();
    if cleaned.is_empty() {
        return Err(DownloadFailure::FileSystem {
            message: "Invalid file name".to_string(),
            retryable: false,
        }
        .into());
    }

    let extension = Path::new(cleaned)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    if extension.is_some_and(|ext| BLOCKED_EXTENSIONS.contains(&ext.as_str())) {
        return Err(DownloadFailure::FileSystem {
            message: format!("Refusing to download executable file type: {cleaned}"),
            retryable: false,
        }
        .into());
    }

    let mut safe = if is_windows_reserved_name(cleaned) {
        format!("_{cleaned}")
    } else {
        cleaned.to_string()
    };

    safe = shorten_file_name(&safe, file_name, MAX_FILENAME_UTF8_BYTES, MAX_FILENAME_UTF8_BYTES);
    Ok(safe)
}

fn resolve_download_path(directory: &str, file_name: &str) -> Result<PathBuf> {
    let dir_path = Path::new(directory);
    if dir_path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return Err(DownloadFailure::FileSystem {
            message: "Invalid download directory".to_string(),
            retryable: false,
        }
        .into());
    }

    let mut safe_name = sanitize_file_name(file_name)?;

    #[cfg(target_os = "windows")]
    {
        let dir_utf16: usize = directory.encode_utf16().count();
        // Reserve 1 separator char so the full path stays under MAX_PATH when
        // possible, allowing Windows Explorer and comic readers to open it.
        let available_utf16 = WINDOWS_SAFE_PATH_UTF16_LEN
            .saturating_sub(dir_utf16.saturating_add(1))
            .clamp(24, MAX_FILENAME_UTF8_BYTES);
        safe_name = shorten_file_name(
            &safe_name,
            file_name,
            MAX_FILENAME_UTF8_BYTES,
            available_utf16,
        );
    }

    Ok(dir_path.join(safe_name))
}

/// On Windows, opt into extended-length paths (`\\?\...`) when the base
/// download folder itself is deeply nested so filesystem calls still succeed.
#[cfg(target_os = "windows")]
fn to_fs_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    if raw.starts_with(r"\\?\") || raw.encode_utf16().count() < 240 {
        return path.to_path_buf();
    }
    let normalized = raw.replace('/', "\\");
    if let Some(unc_rest) = normalized.strip_prefix(r"\\") {
        PathBuf::from(format!(r"\\?\UNC\{unc_rest}"))
    } else if path.is_absolute() {
        PathBuf::from(format!(r"\\?\{normalized}"))
    } else {
        path.to_path_buf()
    }
}

#[cfg(not(target_os = "windows"))]
fn to_fs_path(path: &Path) -> PathBuf {
    path.to_path_buf()
}

fn is_vk_upgradeable_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "vk.com"
        || host == "vk.ru"
        || host.ends_with(".vk.com")
        || host.ends_with(".vk.ru")
        || host.ends_with(".userapi.com")
        || host.ends_with(".vkuseraudio.net")
}

fn normalize_download_url(raw_url: &str) -> Result<String> {
    let trimmed = raw_url.trim();
    if trimmed.starts_with("https://") {
        return Ok(trimmed.to_string());
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        if let Ok(parsed) = reqwest::Url::parse(trimmed) {
            if let Some(host) = parsed.host_str() {
                if is_vk_upgradeable_host(host) {
                    return Ok(format!("https://{rest}"));
                }
                #[cfg(test)]
                if host == "127.0.0.1" || host == "localhost" {
                    return Ok(trimmed.to_string());
                }
            }
        }
    }
    Err(DownloadFailure::FileSystem {
        message: "Only HTTPS downloads are allowed".to_string(),
        retryable: false,
    }
    .into())
}

fn is_retryable_io_error(error: &std::io::Error) -> bool {
    #[cfg(target_os = "windows")]
    if matches!(error.raw_os_error(), Some(32) | Some(33)) {
        // ERROR_SHARING_VIOLATION / ERROR_LOCK_VIOLATION (e.g. AV scanner or closing handle)
        return true;
    }
    matches!(
        error.kind(),
        std::io::ErrorKind::Interrupted | std::io::ErrorKind::WouldBlock
    )
}

fn wrap_fs_error(error: std::io::Error) -> anyhow::Error {
    DownloadFailure::FileSystem {
        retryable: is_retryable_io_error(&error),
        message: error.to_string(),
    }
    .into()
}

fn wrap_reqwest_error(error: reqwest::Error) -> anyhow::Error {
    // Strip URL query strings so signed `hash`/`dl` tokens never appear in logs or UI.
    let safe_error = error.without_url();
    DownloadFailure::Network(safe_error.to_string()).into()
}

fn looks_like_html_content_type(content_type: &str) -> bool {
    let lower = content_type.trim_start().to_ascii_lowercase();
    lower.starts_with("text/html") || lower.starts_with("application/xhtml")
}

fn looks_like_html_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let sample = String::from_utf8_lossy(&bytes[..bytes.len().min(HTML_SNIFF_BYTES)]);
    let trimmed = sample.trim_start_matches(['\u{feff}', ' ', '\t', '\r', '\n']);
    let lower = trimmed.to_ascii_lowercase();
    lower.starts_with("<!doctype html")
        || lower.starts_with("<html")
        || lower.starts_with("<head")
        || lower.starts_with("<body")
        || (lower.starts_with("<?xml") && lower.contains("<html"))
}

fn is_vk_challenge_page(final_url: &str, body_bytes: &[u8]) -> bool {
    let lower_url = final_url.to_ascii_lowercase();
    if lower_url.contains("challenge.html") || lower_url.contains("/challenge") {
        return true;
    }
    let body = String::from_utf8_lossy(&body_bytes[..body_bytes.len().min(HTML_INSPECT_LIMIT)]);
    let lower = body.to_ascii_lowercase();
    lower.contains("challenge.html")
        || lower.contains("big_requests")
        || body.contains("У вас большие запросы")
        || lower.contains("too many requests")
}

fn existing_partial_starts_with_html(fs_path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(fs_path) else {
        return false;
    };
    let mut buf = [0u8; HTML_SNIFF_BYTES];
    match file.read(&mut buf) {
        Ok(n) if n > 0 => looks_like_html_bytes(&buf[..n]),
        _ => false,
    }
}

fn parse_retry_after(response: &reqwest::Response) -> Option<Duration> {
    response
        .headers()
        .get(RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(Duration::from_secs)
}

/// Tag the file as coming from the internet (Mark of the Web), as browsers do,
/// so SmartScreen and Office Protected View still apply when it is opened.
#[cfg(target_os = "windows")]
fn mark_as_downloaded(path: &Path) {
    let fs_path = to_fs_path(path);
    let mut stream = fs_path.into_os_string();
    stream.push(":Zone.Identifier");
    // Non-NTFS volumes (FAT32, exFAT, some shares) have no alternate streams.
    let _ = std::fs::write(stream, "[ZoneTransfer]\r\nZoneId=3\r\n");
}

/// macOS equivalent: the quarantine attribute browsers set, checked by Gatekeeper.
#[cfg(target_os = "macos")]
fn mark_as_downloaded(path: &Path) {
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default();
    let _ = std::process::Command::new("xattr")
        .args(["-w", "com.apple.quarantine"])
        .arg(format!("0081;{timestamp:x};Vkomic;"))
        .arg(path)
        .status();
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn mark_as_downloaded(_path: &Path) {}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DownloadTask {
    pub id: String,
    pub url: String,
    pub directory: String,
    pub file_name: String,
    pub expected_size: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPayload {
    pub id: String,
    pub progress: f64,
    pub received_bytes: u64,
    pub total_bytes: Option<u64>,
    pub speed_bytes: f64,
}

trait DownloadEventSink: Send + Sync {
    fn emit_progress(&self, payload: ProgressPayload) -> Result<()>;
    fn emit_result(&self, payload: serde_json::Value) -> Result<()>;
}

impl DownloadEventSink for AppHandle {
    fn emit_progress(&self, payload: ProgressPayload) -> Result<()> {
        self.emit("download-progress", payload)?;
        Ok(())
    }

    fn emit_result(&self, payload: serde_json::Value) -> Result<()> {
        self.emit("download-result", payload)?;
        Ok(())
    }
}

struct ActiveTask {
    handle: tokio::task::JoinHandle<()>,
    target_key: Option<String>,
}

#[derive(Clone)]
pub struct DownloadManager {
    queue: Arc<Mutex<VecDeque<DownloadTask>>>,
    active: Arc<Mutex<HashMap<String, ActiveTask>>>,
    cancel_tokens: Arc<Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>>,
}

enum DownloadAttemptOutcome {
    Complete,
    MoreData {
        made_progress: bool,
        total_size: Option<u64>,
    },
    RestartFromZero,
}

fn target_path_key(task: &DownloadTask) -> Option<String> {
    resolve_download_path(&task.directory, &task.file_name)
        .ok()
        .map(|p| {
            let s = p.to_string_lossy().to_string();
            #[cfg(target_os = "windows")]
            {
                s.to_ascii_lowercase()
            }
            #[cfg(not(target_os = "windows"))]
            {
                s
            }
        })
}

impl DownloadManager {
    pub fn new() -> Self {
        println!("DEBUG: DownloadManager created");
        Self {
            queue: Arc::new(Mutex::new(VecDeque::new())),
            active: Arc::new(Mutex::new(HashMap::new())),
            cancel_tokens: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn add_task(&self, app: AppHandle, task: DownloadTask) {
        println!("DEBUG: add_task called for {}", task.id);
        let mut queue = self.queue.lock().await;
        let active = self.active.lock().await;
        if active.contains_key(&task.id) || queue.iter().any(|existing| existing.id == task.id) {
            println!("DEBUG: Task {} is already queued or active; ignoring duplicate", task.id);
            return;
        }
        drop(active);
        queue.push_back(task);
        println!("DEBUG: Task pushed to queue. Queue size: {}", queue.len());
        drop(queue);
        self.schedule_next(app).await;
    }

    pub async fn cancel_task(&self, app: AppHandle, task_id: String) -> bool {
        // Also remove pending tasks that have not entered an active slot yet,
        // otherwise they would start in the background after being paused/canceled.
        let was_queued = {
            let mut queue = self.queue.lock().await;
            let before = queue.len();
            queue.retain(|task| task.id != task_id);
            queue.len() != before
        };

        let (was_active, active_handle) = {
            let mut cancel_tokens = self.cancel_tokens.lock().await;
            let mut active = self.active.lock().await;
            let sender = cancel_tokens.remove(&task_id);
            let active_task = active.remove(&task_id);
            if let Some(sender) = sender.as_ref() {
                let _ = sender.send(true);
            }
            (
                sender.is_some() || active_task.is_some(),
                active_task.map(|t| t.handle),
            )
        };

        // On Windows, wait until the aborted worker drops its file handle so an
        // immediate resume does not hit ERROR_SHARING_VIOLATION.
        if let Some(handle) = active_handle {
            handle.abort();
            let _ = handle.await;
        }

        if was_queued || was_active {
            let _ = app.emit(
                "download-result",
                serde_json::json!({
                    "id": task_id,
                    "ok": false,
                    "status": "aborted"
                }),
            );
            self.schedule_next(app).await;
            return true;
        }

        false
    }

    pub async fn reset_task(&self, app: AppHandle, task_id: String) -> bool {
        let mut queue = self.queue.lock().await;
        let queued_before = queue.len();
        queue.retain(|task| task.id != task_id);
        let was_queued = queue.len() != queued_before;
        drop(queue);

        let (was_active, active_handle) = {
            let mut cancel_tokens = self.cancel_tokens.lock().await;
            let mut active = self.active.lock().await;
            let sender = cancel_tokens.remove(&task_id);
            let active_task = active.remove(&task_id);
            if let Some(sender) = sender.as_ref() {
                let _ = sender.send(true);
            }
            (
                sender.is_some() || active_task.is_some(),
                active_task.map(|t| t.handle),
            )
        };

        // On Windows, wait until the aborted worker has released its file
        // handle before the reset command renames the partial file.
        if let Some(handle) = active_handle {
            handle.abort();
            let _ = handle.await;
        }

        self.schedule_next(app).await;
        was_queued || was_active
    }

    pub async fn clear_queue(&self, app: AppHandle) -> usize {
        let mut queue = self.queue.lock().await;
        let queue_count = queue.len();
        queue.clear();
        drop(queue);

        let mut handles = Vec::new();
        let active_count = {
            let mut cancel_tokens = self.cancel_tokens.lock().await;
            let mut active = self.active.lock().await;
            let count = active.len();

            for (id, sender) in cancel_tokens.drain() {
                let _ = sender.send(true);
                if let Some(active_task) = active.remove(&id) {
                    active_task.handle.abort();
                    handles.push(active_task.handle);
                }

                let _ = app.emit(
                    "download-result",
                    serde_json::json!({
                        "id": id,
                        "ok": false,
                        "status": "aborted"
                    }),
                );
            }
            count
        };

        for handle in handles {
            let _ = handle.await;
        }

        let total_cancelled = queue_count + active_count;

        self.schedule_next(app).await;

        total_cancelled
    }

    fn trigger_next(&self, app: AppHandle) {
        let manager = self.clone();
        tokio::spawn(async move {
            manager.schedule_next(app).await;
        });
    }

    async fn schedule_next(&self, app: AppHandle) {
        // Lock Queue FIRST to prevent races between checking active capacity and popping work.
        let mut queue = self.queue.lock().await;
        if queue.is_empty() {
            println!("DEBUG: Queue empty, nothing to schedule.");
            return;
        }

        // Lock Active SECOND
        let mut active = self.active.lock().await;
        if active.len() >= MAX_ACTIVE_DOWNLOADS {
            println!(
                "DEBUG: Active slots full ({}/{}). Waiting.",
                active.len(),
                MAX_ACTIVE_DOWNLOADS
            );
            return;
        }

        // Skip queued tasks whose resolved target path is currently being
        // written by another active download (prevents sharing violations when
        // two VK documents sanitize to the same filename).
        let next_index = queue.iter().position(|candidate| {
            let candidate_key = target_path_key(candidate);
            candidate_key.is_none()
                || !active
                    .values()
                    .any(|running| running.target_key == candidate_key)
        });

        let Some(index) = next_index else {
            println!("DEBUG: Queued tasks share target path with active downloads; waiting.");
            return;
        };

        if let Some(task) = queue.remove(index) {
            println!("DEBUG: Popped task {} from queue. Starting...", task.id);
            let id = task.id.clone();
            let target_key = target_path_key(&task);

            let manager_clone = self.clone();
            let app_clone = app.clone();
            let id_for_closure = id.clone();

            let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);

            let handle = tokio::spawn(async move {
                println!("DEBUG: Worker started for task {}", id_for_closure);
                let result = download_file_worker(&app_clone, task, cancel_rx).await;
                println!("DEBUG: Worker finished for task {}", id_for_closure);

                // Cleanup
                let mut active = manager_clone.active.lock().await;
                active.remove(&id_for_closure);
                drop(active);

                let mut cancel_tokens = manager_clone.cancel_tokens.lock().await;
                cancel_tokens.remove(&id_for_closure);
                drop(cancel_tokens);

                if let Err(e) = result {
                    let failure = e.downcast_ref::<DownloadFailure>();
                    println!("DEBUG: Task {} failed: {}", id_for_closure, e);
                    let _ = app_clone.emit(
                        "download-result",
                        serde_json::json!({
                            "id": id_for_closure,
                            "ok": false,
                            "error": e.to_string(),
                            "reason": failure.map(DownloadFailure::reason)
                        }),
                    );
                } else {
                    println!("DEBUG: Task {} success", id_for_closure);
                }

                // Trigger next loop
                manager_clone.trigger_next(app_clone);
            });

            // Insert handle to active map
            active.insert(id.clone(), ActiveTask { handle, target_key });

            // Register cancel token
            let mut cancel_tokens = self.cancel_tokens.lock().await;
            cancel_tokens.insert(id, cancel_tx);

            // Drop locks before triggering recursive scheduling to allow parallelism
            drop(active);
            drop(queue);
            drop(cancel_tokens);

            // Try to schedule more immediately if capacity remains
            self.trigger_next(app.clone());
        }
    }
}

async fn download_file_worker<S: DownloadEventSink>(
    sink: &S,
    mut task: DownloadTask,
    cancel_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    task.url = normalize_download_url(&task.url)?;
    let path = resolve_download_path(&task.directory, &task.file_name)?;
    let fs_path = to_fs_path(&path);

    // HTTP/1.1 only: over HTTP/2 (enabled for reqwest by tauri-plugin-http), vk.ru
    // answers document links with its "У вас большие запросы!" check page
    // (challenge.html) instead of redirecting to the file.
    // Enable cookie_store so redirect dances on vk.ru keep any transient cookies
    // within this download, and set connect/read timeouts so stalled CDN sockets
    // recover instead of hanging a worker slot forever.
    let builder = reqwest::Client::builder()
        .user_agent(VKOMIC_USER_AGENT)
        .http1_only()
        .cookie_store(true)
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT);
    #[cfg(test)]
    let builder = builder.no_proxy();
    let client = builder.build().map_err(wrap_reqwest_error)?;

    let mut consecutive_failures = 0usize;
    let mut stream_failures = 0usize;
    let mut rate_limit_retries = 0usize;
    let mut total_chunks = 0usize;
    let mut restarted_from_zero = false;
    let mut force_restart = false;
    let mut known_total = task.expected_size.filter(|&size| size > 0);

    loop {
        let chunk_size =
            (stream_failures >= FALLBACK_AFTER_FAILURES).then_some(FALLBACK_CHUNK_SIZE);
        match download_file_attempt(
            sink,
            &task,
            &path,
            &fs_path,
            &cancel_rx,
            &client,
            chunk_size,
            known_total,
            force_restart,
        )
        .await
        {
            Ok(DownloadAttemptOutcome::Complete) => {
                mark_as_downloaded(&path);
                return Ok(());
            }
            Ok(DownloadAttemptOutcome::MoreData {
                made_progress,
                total_size,
            }) => {
                force_restart = false;
                if let Some(total) = total_size.filter(|&s| s > 0) {
                    known_total = Some(total);
                }
                if made_progress {
                    consecutive_failures = 0;
                }
                total_chunks += 1;
                if total_chunks >= MAX_TOTAL_CHUNKS {
                    return Err(DownloadFailure::Network(
                        "Download exceeded maximum chunk count".to_string(),
                    )
                    .into());
                }
                continue;
            }
            Ok(DownloadAttemptOutcome::RestartFromZero) => {
                if restarted_from_zero {
                    return Err(DownloadFailure::HttpStatus(StatusCode::RANGE_NOT_SATISFIABLE).into());
                }
                restarted_from_zero = true;
                force_restart = true;
                continue;
            }
            Err(error) if *cancel_rx.borrow() => return Err(error),
            Err(error) => {
                let failure = error.downcast_ref::<DownloadFailure>();
                let retryable = failure.map_or(true, DownloadFailure::is_retryable);
                if !retryable {
                    return Err(error);
                }

                if matches!(failure, Some(DownloadFailure::RateLimited { .. })) {
                    rate_limit_retries += 1;
                    if rate_limit_retries > MAX_RATE_LIMIT_RETRIES {
                        return Err(error);
                    }
                } else {
                    consecutive_failures += 1;
                    if failure.map_or(true, DownloadFailure::counts_toward_chunk_fallback) {
                        stream_failures += 1;
                    }
                    if consecutive_failures >= MAX_DOWNLOAD_ATTEMPTS {
                        return Err(error);
                    }
                }

                let delay = failure
                    .map(|f| f.retry_delay(consecutive_failures.max(rate_limit_retries)))
                    .unwrap_or_else(|| Duration::from_secs(1));

                // VK sometimes closes a ranged response before its declared end.
                // Partial bytes are safely retained; retrying with a new Range
                // request resumes from the current file size.
                println!(
                    "DEBUG: Download attempt failed for {} (consecutive {}/{}): {:#}. Retrying in {:?}{}...",
                    task.id,
                    consecutive_failures,
                    MAX_DOWNLOAD_ATTEMPTS,
                    error,
                    delay,
                    if stream_failures == FALLBACK_AFTER_FAILURES {
                        " with 32 MiB chunks"
                    } else {
                        ""
                    }
                );
                #[cfg(not(test))]
                tokio::time::sleep(delay).await;
                #[cfg(test)]
                tokio::time::sleep(delay.min(Duration::from_millis(10))).await;
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn download_file_attempt<S: DownloadEventSink>(
    sink: &S,
    task: &DownloadTask,
    path: &Path,
    fs_path: &Path,
    cancel_rx: &tokio::sync::watch::Receiver<bool>,
    client: &reqwest::Client,
    chunk_size: Option<u64>,
    known_total: Option<u64>,
    force_restart: bool,
) -> Result<DownloadAttemptOutcome> {
    println!("DEBUG: Worker processing task {}", task.id);
    println!("DEBUG: Target file path: {:?}", path);

    // Ensure directory exists
    if let Some(parent) = fs_path.parent() {
        if !parent.exists() {
            println!("DEBUG: Creating directory: {:?}", parent);
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(wrap_fs_error)?;
        }
    }

    let mut start_byte = 0u64;
    if !force_restart && fs_path.exists() {
        let existing_len = std::fs::metadata(fs_path).map_err(wrap_fs_error)?.len();
        let oversized = known_total.is_some_and(|total| existing_len > total);
        let is_corrupt_html = existing_len > 0 && existing_partial_starts_with_html(fs_path);
        if oversized || is_corrupt_html {
            println!(
                "DEBUG: Discarding invalid partial file for {} (len={}, expected={:?}, html={})",
                task.id, existing_len, known_total, is_corrupt_html
            );
            start_byte = 0;
        } else {
            start_byte = existing_len;
        }
    }

    // Keep the UI in sync with the worker even if VK resets the stream before
    // the first chunk reaches the throttled progress reporter. Never report
    // >= 100% before completion is actually verified with the server.
    let initial_progress = known_total
        .filter(|&total| total > 0)
        .map(|total| ((start_byte as f64 / total as f64) * 100.0).min(99.9))
        .unwrap_or(0.0);
    let _ = sink.emit_progress(ProgressPayload {
        id: task.id.clone(),
        progress: initial_progress,
        received_bytes: start_byte,
        total_bytes: known_total,
        speed_bytes: 0.0,
    });

    // Normal downloads keep the original single response. After two failed
    // attempts, request bounded ranges with identity encoding so one unstable
    // CDN response cannot discard the already-written prefix.
    let mut request = client.get(&task.url);
    if let Some(chunk_size) = chunk_size {
        let mut range_end = start_byte.saturating_add(chunk_size - 1);
        if let Some(total) = known_total {
            if start_byte < total {
                range_end = range_end.min(total - 1);
            }
        }
        println!(
            "DEBUG: Fallback request bytes {}-{} for {}",
            start_byte, range_end, task.id
        );
        request = request
            .header(ACCEPT_ENCODING, "identity")
            .header(RANGE, format!("bytes={start_byte}-{range_end}"));
    } else if start_byte > 0 {
        request = request.header(RANGE, format!("bytes={start_byte}-"));
    }
    let response = request.send().await.map_err(wrap_reqwest_error)?;

    if *cancel_rx.borrow() {
        return Err(anyhow::anyhow!("Download cancelled"));
    }

    let final_url = response.url().as_str().to_string();
    let status = response.status();
    let content_range_total = response
        .headers()
        .get(CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(parse_content_range_total);

    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        if start_byte > 0 && content_range_total == Some(start_byte) {
            let _ = sink.emit_progress(ProgressPayload {
                id: task.id.clone(),
                progress: 100.0,
                received_bytes: start_byte,
                total_bytes: Some(start_byte),
                speed_bytes: 0.0,
            });
            sink.emit_result(serde_json::json!({
                "id": task.id,
                "ok": true,
                "path": path.to_string_lossy(),
                "size": start_byte
            }))?;
            return Ok(DownloadAttemptOutcome::Complete);
        }
        if start_byte > 0 {
            println!(
                "DEBUG: HTTP 416 for {} (start_byte={}, content_range_total={:?}); restarting from 0",
                task.id, start_byte, content_range_total
            );
            return Ok(DownloadAttemptOutcome::RestartFromZero);
        }
        return Err(DownloadFailure::HttpStatus(status).into());
    }

    if status.is_server_error() {
        return Err(DownloadFailure::StorageUnavailable(status).into());
    }

    if status == StatusCode::TOO_MANY_REQUESTS || status == StatusCode::IM_A_TEAPOT {
        let retry_after = parse_retry_after(&response);
        return Err(DownloadFailure::RateLimited {
            status: Some(status),
            retry_after,
            is_challenge: false,
        }
        .into());
    }

    if matches!(
        status,
        StatusCode::FORBIDDEN | StatusCode::NOT_FOUND | StatusCode::GONE
    ) {
        return Err(DownloadFailure::LinkExpired(status).into());
    }

    if !status.is_success() {
        return Err(DownloadFailure::HttpStatus(status).into());
    }

    // Checked before opening the file: writing VK's error page would leave an
    // HTML page named like the document, or truncate a partial download.
    let is_html_header = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(looks_like_html_content_type);
    if is_html_header {
        let sample = read_bounded_prefix(response, HTML_INSPECT_LIMIT).await;
        if is_vk_challenge_page(&final_url, &sample) {
            return Err(DownloadFailure::RateLimited {
                status: None,
                retry_after: None,
                is_challenge: true,
            }
            .into());
        }
        return Err(DownloadFailure::FileDeleted.into());
    }

    let response_content_length = response.content_length();
    let is_partial_response = status == StatusCode::PARTIAL_CONTENT;

    if is_partial_response {
        let content_range_start = response
            .headers()
            .get(CONTENT_RANGE)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_content_range_start);
        if content_range_start != Some(start_byte) {
            return Err(DownloadFailure::Network(format!(
                "VK returned an invalid Content-Range for resume offset {start_byte}"
            ))
            .into());
        }
    } else {
        // A 200 response ignored Range and contains the full file from byte 0.
        start_byte = 0;
    }

    let total_size = if is_partial_response {
        content_range_total
            .or(known_total)
            .or_else(|| response_content_length.map(|length| length + start_byte))
    } else {
        // A 200 response ignored the Range header and contains the complete
        // representation. Its own length is authoritative when available.
        response_content_length.or(known_total)
    };

    // Open the target file lazily on the first verified non-HTML chunk so an
    // HTML body disguised with a generic Content-Type or an immediate stream
    // error never truncates an existing partial file.
    let mut file: Option<tokio::fs::File> = None;
    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;
    let start_time = std::time::Instant::now();
    let mut last_emit = std::time::Instant::now();

    while let Some(item) = stream.next().await {
        if *cancel_rx.borrow() {
            let _ = sink.emit_result(serde_json::json!({
                "id": task.id.clone(),
                "ok": false,
                "status": "aborted"
            }));
            return Err(anyhow::anyhow!("Download cancelled"));
        }

        let chunk = match item {
            Ok(chunk) => chunk,
            Err(error) => {
                if let Some(ref mut open_file) = file {
                    let _ = open_file.flush().await;
                }
                println!(
                    "DEBUG: Stream interrupted after {} new bytes (resume offset {}).",
                    downloaded, start_byte
                );
                // Only resume immediately during chunked fallback when we
                // actually appended partial bytes; if the server returned 200
                // (ignoring Range), retrying without counting a failure would
                // truncate to 0 in an infinite loop.
                if chunk_size.is_some() && is_partial_response && downloaded > 0 {
                    return Ok(DownloadAttemptOutcome::MoreData {
                        made_progress: true,
                        total_size,
                    });
                }
                return Err(wrap_reqwest_error(error));
            }
        };

        if chunk.is_empty() {
            continue;
        }

        if file.is_none() {
            if start_byte == 0 && looks_like_html_bytes(&chunk) {
                if is_vk_challenge_page(&final_url, &chunk) {
                    return Err(DownloadFailure::RateLimited {
                        status: None,
                        retry_after: None,
                        is_challenge: true,
                    }
                    .into());
                }
                return Err(DownloadFailure::FileDeleted.into());
            }

            let opened = if is_partial_response {
                println!("DEBUG: Status 206 (Partial) - Resuming download");
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(fs_path)
                    .await
                    .map_err(wrap_fs_error)?
            } else {
                println!("DEBUG: Status {} - Overwriting/Creating file", status);
                tokio::fs::OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(fs_path)
                    .await
                    .map_err(wrap_fs_error)?
            };
            file = Some(opened);
        }

        file.as_mut()
            .unwrap()
            .write_all(&chunk)
            .await
            .map_err(wrap_fs_error)?;
        downloaded += chunk.len() as u64;

        let total_downloaded = start_byte + downloaded;

        // Throttle updates to avoid flooding frontend
        if last_emit.elapsed().as_millis() > 100 {
            let elapsed = start_time.elapsed().as_secs_f64();
            let speed = if elapsed > 0.0 {
                downloaded as f64 / elapsed
            } else {
                0.0
            };
            let progress = total_size
                .filter(|&total| total > 0)
                .map(|total| ((total_downloaded as f64 / total as f64) * 100.0).min(99.9))
                .unwrap_or(0.0);

            sink.emit_progress(ProgressPayload {
                id: task.id.clone(),
                progress,
                received_bytes: total_downloaded,
                total_bytes: total_size,
                speed_bytes: speed,
            })?;
            last_emit = std::time::Instant::now();
        }
    }

    if let Some(ref mut open_file) = file {
        open_file.flush().await.map_err(wrap_fs_error)?;
    }

    let total_downloaded = start_byte + downloaded;

    if downloaded == 0 && total_size.is_some_and(|total| total_downloaded < total) {
        return Err(DownloadFailure::Network(
            "VK returned an empty response before the download was complete".to_string(),
        )
        .into());
    }

    if total_size.is_some_and(|total| total_downloaded < total) {
        let progress = total_size
            .filter(|&total| total > 0)
            .map(|total| ((total_downloaded as f64 / total as f64) * 100.0).min(99.9))
            .unwrap_or(0.0);
        sink.emit_progress(ProgressPayload {
            id: task.id.clone(),
            progress,
            received_bytes: total_downloaded,
            total_bytes: total_size,
            speed_bytes: if start_time.elapsed().is_zero() {
                0.0
            } else {
                downloaded as f64 / start_time.elapsed().as_secs_f64()
            },
        })?;

        if chunk_size.is_some() && is_partial_response && downloaded > 0 {
            return Ok(DownloadAttemptOutcome::MoreData {
                made_progress: true,
                total_size,
            });
        }
        let expected = total_size.unwrap_or(0);
        return Err(DownloadFailure::Network(format!(
            "Download ended early ({total_downloaded}/{expected} bytes)"
        ))
        .into());
    }

    if file.is_none() && start_byte == 0 && total_size.map_or(true, |t| t > 0) {
        return Err(DownloadFailure::Network("VK returned an empty file".to_string()).into());
    }

    sink.emit_progress(ProgressPayload {
        id: task.id.clone(),
        progress: 100.0,
        received_bytes: total_downloaded,
        total_bytes: total_size.or(Some(total_downloaded)),
        speed_bytes: if start_time.elapsed().is_zero() {
            0.0
        } else {
            downloaded as f64 / start_time.elapsed().as_secs_f64()
        },
    })?;

    sink.emit_result(serde_json::json!({
        "id": task.id,
        "ok": true,
        "path": path.to_string_lossy(),
        "size": total_downloaded
    }))?;

    Ok(DownloadAttemptOutcome::Complete)
}

async fn read_bounded_prefix(response: reqwest::Response, limit: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(Ok(chunk)) = stream.next().await {
        let remaining = limit.saturating_sub(out.len());
        if remaining == 0 {
            break;
        }
        out.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if out.len() >= limit {
            break;
        }
    }
    out
}

fn parse_content_range_total(value: &str) -> Option<u64> {
    value.trim().rsplit('/').next()?.trim().parse().ok()
}

fn parse_content_range_start(value: &str) -> Option<u64> {
    let trimmed = value.trim();
    let rest = trimmed
        .strip_prefix("bytes ")
        .or_else(|| trimmed.strip_prefix("Bytes "))
        .or_else(|| trimmed.strip_prefix("BYTES "))?;
    rest.split_once('/')?
        .0
        .trim()
        .split_once('-')?
        .0
        .trim()
        .parse()
        .ok()
}

pub async fn reset_partial_download(directory: &str, file_name: &str) -> Result<()> {
    let path = resolve_download_path(directory, file_name)?;
    let fs_path = to_fs_path(&path);
    if fs_path.exists() {
        let safe_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("download");
        preserve_partial(&fs_path, safe_name, "reset").await?;
    }
    Ok(())
}

async fn preserve_partial(path: &Path, file_name: &str, reason: &str) -> Result<()> {
    let suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let backup_path = path.with_file_name(format!("{file_name}.{reason}-backup-{suffix}"));

    tokio::fs::rename(path, &backup_path)
        .await
        .map_err(wrap_fs_error)?;
    println!(
        "DEBUG: Preserved partial download at {:?} ({reason} backup)",
        backup_path,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct TestSink {
        results: std::sync::Mutex<Vec<serde_json::Value>>,
    }

    impl DownloadEventSink for TestSink {
        fn emit_progress(&self, _payload: ProgressPayload) -> Result<()> {
            Ok(())
        }

        fn emit_result(&self, payload: serde_json::Value) -> Result<()> {
            self.results.lock().unwrap().push(payload);
            Ok(())
        }
    }

    fn temp_dir(name: &str) -> PathBuf {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("vkomic_dl_test_{name}_{suffix}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn spawn_http_server<F>(handler: F) -> String
    where
        F: Fn(String, usize) -> Vec<u8> + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handler = Arc::new(handler);
        let counter = Arc::new(AtomicUsize::new(0));

        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let handler = handler.clone();
                let req_num = counter.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let resp = handler(req, req_num);
                    let _ = stream.write_all(&resp).await;
                    let _ = stream.shutdown().await;
                });
            }
        });

        format!("http://{addr}/doc1_2")
    }

    fn parse_range_header(req: &str) -> Option<(u64, Option<u64>)> {
        for line in req.lines() {
            if let Some((name, val)) = line.split_once(':') {
                if name.eq_ignore_ascii_case("range") {
                    let rest = val.trim().strip_prefix("bytes=")?;
                    let (start, end) = rest.split_once('-')?;
                    let start = start.parse().ok()?;
                    let end = if end.is_empty() {
                        None
                    } else {
                        end.parse().ok()
                    };
                    return Some((start, end));
                }
            }
        }
        None
    }

    #[test]
    fn sanitizes_file_names() {
        assert_eq!(
            sanitize_file_name("Astérix: T01/02.pdf").unwrap(),
            "Astérix_ T01_02.pdf"
        );
        assert_eq!(sanitize_file_name("Tome 1.cbz. ").unwrap(), "Tome 1.cbz");
        assert!(sanitize_file_name("..").is_err());
        assert!(sanitize_file_name("Tome 5.pdf.exe").is_err());
        assert!(sanitize_file_name("Tome 5.pdf.EXE.").is_err());
        assert!(sanitize_file_name("lecture.HTA").is_err());
    }

    #[test]
    fn guards_windows_reserved_names_and_long_filenames() {
        assert_eq!(sanitize_file_name("CON.pdf").unwrap(), "_CON.pdf");
        assert_eq!(sanitize_file_name("aux.tome1.cbz").unwrap(), "_aux.tome1.cbz");
        assert_eq!(sanitize_file_name("Conan.pdf").unwrap(), "Conan.pdf");

        let long_a = format!("{} - Tome 01.pdf", "TrèsLongueSérieBD".repeat(15));
        let long_b = format!("{} - Tome 02.pdf", "TrèsLongueSérieBD".repeat(15));
        let safe_a = sanitize_file_name(&long_a).unwrap();
        let safe_b = sanitize_file_name(&long_b).unwrap();
        assert!(safe_a.len() <= MAX_FILENAME_UTF8_BYTES);
        assert!(safe_b.len() <= MAX_FILENAME_UTF8_BYTES);
        assert!(safe_a.ends_with(".pdf"));
        assert!(safe_b.ends_with(".pdf"));
        assert_ne!(safe_a, safe_b);
    }

    #[test]
    fn upgrades_vk_http_and_rejects_other_http() {
        assert_eq!(
            normalize_download_url("http://vk.ru/doc1_2?hash=x").unwrap(),
            "https://vk.ru/doc1_2?hash=x"
        );
        assert_eq!(
            normalize_download_url("http://psv4.userapi.com/file.pdf").unwrap(),
            "https://psv4.userapi.com/file.pdf"
        );
        assert!(normalize_download_url("http://example.com/file.pdf").is_err());
    }

    #[test]
    fn parses_content_range_boundaries() {
        let value = "bytes 33554432-67108863/100000000";
        assert_eq!(parse_content_range_start(value), Some(33_554_432));
        assert_eq!(parse_content_range_total(value), Some(100_000_000));
    }

    #[test]
    fn rejects_invalid_content_range_start() {
        assert_eq!(parse_content_range_start("bytes */100"), None);
        assert_eq!(parse_content_range_start("invalid"), None);
    }

    #[tokio::test]
    async fn recovers_from_oversized_or_html_partial_and_416() {
        let body = b"%PDF-1.4 real comic payload bytes!".to_vec();
        let expected = body.clone();
        let url = spawn_http_server(move |req, _| {
            if let Some((start, _)) = parse_range_header(&req) {
                if start >= expected.len() as u64 {
                    return b"HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec();
                }
            }
            let mut resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                expected.len()
            )
            .into_bytes();
            resp.extend_from_slice(&expected);
            resp
        })
        .await;

        let dir = temp_dir("html_partial");
        let file_path = dir.join("Comic.pdf");
        // Seed a leftover HTML page on disk from an older version.
        std::fs::write(&file_path, b"<!DOCTYPE html><html><body>Error</body></html>").unwrap();

        let sink = TestSink::default();
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let task = DownloadTask {
            id: "doc_1".to_string(),
            url,
            directory: dir.to_string_lossy().to_string(),
            file_name: "Comic.pdf".to_string(),
            expected_size: None,
        };

        download_file_worker(&sink, task, rx).await.unwrap();
        assert_eq!(std::fs::read(&file_path).unwrap(), body);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn resumes_after_truncated_stream_and_clamps_range_end() {
        let payload: Vec<u8> = (0u8..=255).cycle().take(6000).collect();
        let expected = payload.clone();
        let url = spawn_http_server(move |req, req_num| {
            let total = expected.len() as u64;
            if req_num == 0 {
                // Declare full Content-Length but close after 2000 bytes.
                let mut resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: {total}\r\nConnection: close\r\n\r\n"
                )
                .into_bytes();
                resp.extend_from_slice(&expected[..2000]);
                return resp;
            }
            if req_num == 1 {
                // Second drop after another 2000 bytes (triggers chunk fallback).
                let (start, _) = parse_range_header(&req).unwrap_or((0, None));
                let start = start as usize;
                let mut resp = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: application/pdf\r\nContent-Range: bytes {start}-{}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    total - 1,
                    expected.len() - start
                )
                .into_bytes();
                resp.extend_from_slice(&expected[start..start + 2000]);
                return resp;
            }
            // Third request: chunk fallback MUST clamp range_end to total - 1.
            let (start, end) = parse_range_header(&req).expect("fallback range header");
            assert_eq!(start, 4000);
            assert_eq!(end, Some(total - 1));
            let slice = &expected[start as usize..];
            let mut resp = format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Type: application/pdf\r\nContent-Range: bytes {start}-{}/{total}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                total - 1,
                slice.len()
            )
            .into_bytes();
            resp.extend_from_slice(slice);
            resp
        })
        .await;

        let dir = temp_dir("resume_clamp");
        let sink = TestSink::default();
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let task = DownloadTask {
            id: "doc_2".to_string(),
            url,
            directory: dir.to_string_lossy().to_string(),
            file_name: "BigComic.pdf".to_string(),
            expected_size: Some(payload.len() as u64),
        };

        download_file_worker(&sink, task, rx).await.unwrap();
        assert_eq!(std::fs::read(dir.join("BigComic.pdf")).unwrap(), payload);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn distinguishes_vk_challenge_from_deleted_html_and_sniffs_body() {
        let challenge_url = spawn_http_server(|_, _| {
            let html = "<!doctype html><html><title>challenge</title><body>У вас большие запросы!</body></html>";
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{html}",
                html.len()
            )
            .into_bytes()
        })
        .await;

        let dir = temp_dir("html_sniff");
        let sink = TestSink::default();
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let err = download_file_worker(
            &sink,
            DownloadTask {
                id: "doc_3".to_string(),
                url: challenge_url,
                directory: dir.to_string_lossy().to_string(),
                file_name: "Blocked.pdf".to_string(),
                expected_size: None,
            },
            rx,
        )
        .await
        .unwrap_err();

        let failure = err.downcast_ref::<DownloadFailure>().unwrap();
        assert_eq!(failure.reason(), "vk_rate_limited");
        assert!(!dir.join("Blocked.pdf").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reports_link_expired_on_403_and_does_not_loop_on_200_drops() {
        let url_403 = spawn_http_server(|_, _| {
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()
        })
        .await;

        let dir = temp_dir("err_403");
        let sink = TestSink::default();
        let (_tx, rx) = tokio::sync::watch::channel(false);
        let err = download_file_worker(
            &sink,
            DownloadTask {
                id: "doc_4".to_string(),
                url: url_403,
                directory: dir.to_string_lossy().to_string(),
                file_name: "Expired.pdf".to_string(),
                expected_size: None,
            },
            rx,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.downcast_ref::<DownloadFailure>().unwrap().reason(),
            "vk_link_expired"
        );
        let _ = std::fs::remove_dir_all(&dir);

        // Server ignores Range (always returns 200) and drops mid-stream: must
        // stop after MAX_DOWNLOAD_ATTEMPTS instead of looping forever.
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_clone = hits.clone();
        let url_200_drop = spawn_http_server(move |_, _| {
            hits_clone.fetch_add(1, Ordering::SeqCst);
            let mut resp = b"HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: 4000\r\nConnection: close\r\n\r\n"
                .to_vec();
            resp.extend_from_slice(&[b'A'; 500]);
            resp
        })
        .await;

        let dir2 = temp_dir("err_200_drop");
        let sink2 = TestSink::default();
        let (_tx2, rx2) = tokio::sync::watch::channel(false);
        let err2 = download_file_worker(
            &sink2,
            DownloadTask {
                id: "doc_5".to_string(),
                url: url_200_drop,
                directory: dir2.to_string_lossy().to_string(),
                file_name: "NoRange.pdf".to_string(),
                expected_size: Some(4000),
            },
            rx2,
        )
        .await
        .unwrap_err();
        assert_eq!(
            err2.downcast_ref::<DownloadFailure>().unwrap().reason(),
            "network_error"
        );
        assert_eq!(hits.load(Ordering::SeqCst), MAX_DOWNLOAD_ATTEMPTS);
        let _ = std::fs::remove_dir_all(&dir2);
    }
}
