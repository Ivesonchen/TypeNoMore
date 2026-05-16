//! Drives the GitHub Device Flow by spawning `copilot login` and parsing
//! its stdout/stderr. Mirrors `electron/backend/copilot/provider.ts::login`
//! from Cat Claw.
//!
//! The CLI prints the user code + verification URL to stdout, then keeps
//! running until the user completes auth in their browser. We surface the
//! code to the renderer via the `auth://device-flow` event the moment we
//! see it, then await the process exit.

use std::path::Path;
use std::process::Stdio;
use std::sync::Arc;

use once_cell::sync::Lazy;
use regex::Regex;
use tokio::io::BufReader;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tokio::time::{timeout, Duration};
use tracing::{info, warn};

use super::types::AuthError;

/// Initial wait for the device code on stdout. Cat Claw uses 30s; we match.
const DEVICE_CODE_TIMEOUT: Duration = Duration::from_secs(30);
/// After the device code is shown, the user has this long to complete the
/// browser flow before we kill the subprocess. Cat Claw uses 2 min.
const COMPLETION_TIMEOUT: Duration = Duration::from_secs(120);
/// Cap on captured CLI output (per Cat Claw — prevents pipe-buffer deadlock).
const MAX_OUTPUT_BYTES: usize = 64 * 1024;

static CODE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)code[:\s]+([A-Z0-9]{4}-[A-Z0-9]{4})").unwrap());
static URI_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(https://github\.com/login/device)").unwrap());

#[derive(Debug)]
pub struct DeviceCode {
    pub user_code: String,
    pub verification_uri: String,
}

/// Manages the lifecycle of the `copilot login` subprocess. Held inside
/// `AuthService` so a second sign-in attempt can cancel the first.
#[derive(Default)]
pub struct LoginSession {
    child: Mutex<Option<Child>>,
}

impl LoginSession {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Cancels any in-flight `copilot login` process. Safe to call multiple
    /// times.
    pub async fn cancel(&self) {
        let mut guard = self.child.lock().await;
        if let Some(mut child) = guard.take() {
            let _ = child.start_kill();
            let _ = child.wait().await;
            info!("cancelled in-flight copilot login");
        }
    }

    /// Spawns `copilot login` and waits until either:
    ///  - we parse a device code from stdout (returned via `on_code`), then
    ///    block until the CLI exits (success means the user completed auth);
    ///  - the CLI exits before printing a code (already authed → success);
    ///  - a timeout elapses → kill + error.
    ///
    /// `on_code` is invoked exactly once when the device code becomes
    /// available, before we wait for the user to finish in the browser.
    pub async fn run<F>(self: &Arc<Self>, cli_path: &Path, on_code: F) -> Result<(), AuthError>
    where
        F: FnOnce(DeviceCode) + Send + 'static,
    {
        // If a previous login is still alive, kill it first.
        self.cancel().await;

        let mut cmd = Command::new(cli_path);
        cmd.arg("login")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // Strip GH_TOKEN/GITHUB_TOKEN so the CLI uses its own device flow,
        // matching Cat Claw's client-factory clean-env pattern.
        cmd.env_remove("GH_TOKEN").env_remove("GITHUB_TOKEN");
        #[cfg(target_os = "windows")]
        {
            // Hide the console window the CLI would otherwise pop up.
            // `creation_flags` is an inherent method on `tokio::process::Command`,
            // so unlike `std::process::Command` we don't need a trait import.
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| AuthError::CliSpawn(format!("spawn copilot login: {e}")))?;

        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");

        // Stash the child so cancel() can reach it.
        {
            let mut guard = self.child.lock().await;
            *guard = Some(child);
        }

        // Tee both pipes into a shared buffer; emit the device code the
        // moment we see it.
        let (code_tx, code_rx) = tokio::sync::oneshot::channel::<DeviceCode>();
        let buffer = Arc::new(Mutex::new(String::new()));
        let code_tx = Arc::new(Mutex::new(Some(code_tx)));

        let stdout_task = tokio::spawn(scan_stream(
            BufReader::new(stdout),
            buffer.clone(),
            code_tx.clone(),
        ));
        let stderr_task = tokio::spawn(scan_stream(
            BufReader::new(stderr),
            buffer.clone(),
            code_tx.clone(),
        ));

        // Wait up to DEVICE_CODE_TIMEOUT for the code (or for the process
        // to exit early — which means it was already authed).
        let code_result = timeout(DEVICE_CODE_TIMEOUT, code_rx).await;
        match code_result {
            Ok(Ok(code)) => {
                info!(user_code = %code.user_code, "device code received");
                on_code(code);
            }
            Ok(Err(_dropped)) => {
                // No code arrived because both stream tasks finished — the
                // CLI exited before printing a code. Fall through to wait()
                // and treat exit code 0 as "already authenticated".
            }
            Err(_elapsed) => {
                self.cancel().await;
                let captured = buffer.lock().await.clone();
                return Err(AuthError::DeviceFlowTimeout(format!(
                    "no device code from `copilot login` within {}s. CLI output: {}",
                    DEVICE_CODE_TIMEOUT.as_secs(),
                    truncate(&captured, 500)
                )));
            }
        }

        // Now wait for the CLI to finish (or the completion timeout).
        let exit_status = {
            let mut guard = self.child.lock().await;
            let mut child = guard.take().ok_or_else(|| {
                AuthError::Internal("login child handle missing".into())
            })?;
            drop(guard);
            match timeout(COMPLETION_TIMEOUT, child.wait()).await {
                Ok(Ok(status)) => status,
                Ok(Err(e)) => {
                    return Err(AuthError::CliSpawn(format!("wait copilot login: {e}")));
                }
                Err(_elapsed) => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    return Err(AuthError::DeviceFlowTimeout(format!(
                        "user did not complete browser sign-in within {}s",
                        COMPLETION_TIMEOUT.as_secs()
                    )));
                }
            }
        };

        // Make sure the stream tasks have flushed.
        let _ = stdout_task.await;
        let _ = stderr_task.await;

        if !exit_status.success() {
            let captured = buffer.lock().await.clone();
            warn!(
                exit = ?exit_status.code(),
                output = %truncate(&captured, 500),
                "copilot login exited non-zero"
            );
            return Err(AuthError::DeviceFlowFailed(format!(
                "copilot login exited with status {:?}",
                exit_status.code()
            )));
        }
        Ok(())
    }
}

async fn scan_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: BufReader<R>,
    buffer: Arc<Mutex<String>>,
    code_tx: Arc<Mutex<Option<tokio::sync::oneshot::Sender<DeviceCode>>>>,
) {
    let mut chunk = [0u8; 1024];
    loop {
        let n = match reader.read(&mut chunk).await {
            Ok(0) => return,
            Ok(n) => n,
            Err(_) => return,
        };
        let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
        info!(target: "copilot_login", "{}", text.trim_end());

        let mut buf = buffer.lock().await;
        if buf.len() < MAX_OUTPUT_BYTES {
            buf.push_str(&text);
        }
        // Try to extract the device code from the cumulative buffer.
        if let Some(code) = extract_device_code(&buf) {
            drop(buf);
            let mut tx_guard = code_tx.lock().await;
            if let Some(tx) = tx_guard.take() {
                let _ = tx.send(code);
            }
        }
    }
}

fn extract_device_code(text: &str) -> Option<DeviceCode> {
    let user_code = CODE_RE.captures(text)?.get(1)?.as_str().to_owned();
    let verification_uri = URI_RE
        .captures(text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_owned())
        .unwrap_or_else(|| "https://github.com/login/device".to_owned());
    Some(DeviceCode {
        user_code,
        verification_uri,
    })
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_owned()
    } else {
        format!("{}…", &s[..max])
    }
}

// `BufReader::read` requires `AsyncReadExt` to be in scope.
use tokio::io::AsyncReadExt;
