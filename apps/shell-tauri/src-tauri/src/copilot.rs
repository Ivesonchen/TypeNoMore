//! Non-interactive Copilot inference via the bundled `copilot` CLI.
//!
//! We invoke the CLI's `-p/--prompt` mode (added in v0.0.330+) which exits
//! after a single completion. Output is captured from stdout and returned
//! verbatim; stderr is logged for diagnostics.
//!
//! ## Why this is locked down
//!
//! The Copilot CLI is an *agentic* tool — by default it can run shell
//! commands, edit files, fetch URLs, etc. For dictation post-processing
//! and similar text-in/text-out use cases we don't want any of that, both
//! because it's wasteful (cold-start MCP probes) and because dictated
//! audio is untrusted input that a clever attacker could craft to issue
//! tool calls. We pass:
//!
//!   - `--allow-all-tools`   — required for non-interactive mode at all
//!   - `--available-tools`   — but with no values, so the whitelist is
//!                             empty and the model can't actually invoke
//!                             anything (verified empirically against
//!                             CLI v0.0.330+ on Windows)
//!   - `--no-ask-user`       — and don't ask the user mid-flow
//!   - `--disable-builtin-mcps` — skip the github MCP server probe
//!   - `--no-color` + `--silent` — clean stdout for parsing
//!   - `-C <empty-temp-dir>` — sandbox the working dir
//!
//! See `voice-dictation-plan.md` §6.10.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use thiserror::Error;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::timeout;
use tracing::{info, warn};

use crate::auth::AuthService;
use crate::cli_path;

/// Hard ceiling on how long a single `copilot -p` call may run before we
/// kill it. Voice dictation post-processing should be a few seconds at
/// most; allow some headroom for cold-start.
const COMPLETION_TIMEOUT: Duration = Duration::from_secs(60);
/// Hard ceiling on captured output. 256 KB is plenty for a chat response
/// and prevents an unbounded child from exhausting our memory.
const MAX_OUTPUT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteRequest {
    pub prompt: String,
    /// Optional model name forwarded as `--model`. When `None`, the CLI
    /// uses whatever the user has configured globally.
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompleteResponse {
    /// Trimmed stdout from the CLI.
    pub text: String,
    /// Tail of stderr, useful for surfacing CLI warnings in dev.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopilotStatus {
    pub authenticated: bool,
    /// `true` once we've successfully resolved the bundled CLI binary.
    pub cli_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
}

#[derive(Debug, Error)]
pub enum CopilotError {
    #[error("Not signed in to Copilot. Run sign-in first.")]
    NotSignedIn,

    #[error("Copilot CLI not available: {0}")]
    CliUnavailable(String),

    #[error("Failed to spawn `copilot`: {0}")]
    Spawn(String),

    #[error("`copilot` exited with status {code:?}: {stderr}")]
    NonZeroExit { code: Option<i32>, stderr: String },

    #[error("`copilot` did not complete within {0}s")]
    Timeout(u64),

    #[error("Internal error: {0}")]
    Internal(String),
}

impl serde::Serialize for CopilotError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("CopilotError", 2)?;
        let kind = match self {
            CopilotError::NotSignedIn => "NotSignedIn",
            CopilotError::CliUnavailable(_) => "CliUnavailable",
            CopilotError::Spawn(_) => "Spawn",
            CopilotError::NonZeroExit { .. } => "NonZeroExit",
            CopilotError::Timeout(_) => "Timeout",
            CopilotError::Internal(_) => "Internal",
        };
        s.serialize_field("kind", kind)?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

pub struct CopilotService;

impl CopilotService {
    pub fn new() -> Self {
        Self
    }

    /// Reports whether the user is signed in and the bundled CLI is
    /// reachable. Cheap — only does filesystem checks.
    pub async fn status(&self, auth: &AuthService) -> CopilotStatus {
        let account = auth.get_account().await.ok().flatten();
        let cli_path_result = cli_path::get_bundled_cli_path();
        let (cli_available, cli_path) = match &cli_path_result {
            Ok(p) => (true, Some(p.display().to_string())),
            Err(_) => (false, None),
        };
        CopilotStatus {
            authenticated: account.is_some(),
            cli_available,
            login: account.map(|a| a.login),
            cli_path,
        }
    }

    pub async fn complete(
        &self,
        auth: &AuthService,
        req: CompleteRequest,
    ) -> Result<CompleteResponse, CopilotError> {
        if auth.get_account().await.ok().flatten().is_none() {
            return Err(CopilotError::NotSignedIn);
        }
        let cli = cli_path::get_bundled_cli_path()
            .map_err(|e| CopilotError::CliUnavailable(e.to_string()))?;
        run_complete(&cli, req).await
    }
}

impl Default for CopilotService {
    fn default() -> Self {
        Self::new()
    }
}

async fn run_complete(
    cli_path: &Path,
    req: CompleteRequest,
) -> Result<CompleteResponse, CopilotError> {
    // A throwaway cwd keeps the agent from accidentally seeing user files.
    // We don't bother cleaning up — the OS does it on reboot, and the dir
    // stays empty because all tools are denied.
    let cwd = std::env::temp_dir().join(format!("voice-dictation-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&cwd);

    let mut cmd = Command::new(cli_path);
    cmd.arg("-p")
        .arg(&req.prompt)
        .arg("--silent")
        .arg("--no-color")
        .arg("--allow-all-tools") // required for non-interactive mode
        // …with the available-tools whitelist set to empty so the model
        // can't actually call anything. This is stronger than --deny-tool
        // (which is per-tool) and the CLI accepts the bare flag.
        .arg("--available-tools")
        .arg("--no-ask-user")
        .arg("--disable-builtin-mcps")
        .arg("--no-auto-update")
        .arg("--output-format")
        .arg("text")
        .arg("-C")
        .arg(&cwd)
        .env_remove("GH_TOKEN")
        .env_remove("GITHUB_TOKEN")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    if let Some(model) = req.model.as_deref().filter(|s| !s.is_empty()) {
        cmd.arg("--model").arg(model);
    }

    #[cfg(target_os = "windows")]
    {
        // Hide the console window the CLI would otherwise pop up.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| CopilotError::Spawn(format!("{e}")))?;

    let mut stdout_pipe = child.stdout.take().expect("piped stdout");
    let mut stderr_pipe = child.stderr.take().expect("piped stderr");

    let collect = async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut out_buf = [0u8; 4096];
        let mut err_buf = [0u8; 4096];
        let mut out_done = false;
        let mut err_done = false;
        while !(out_done && err_done) {
            tokio::select! {
                n = stdout_pipe.read(&mut out_buf), if !out_done => match n {
                    Ok(0) => out_done = true,
                    Ok(n) => {
                        if stdout.len() + n <= MAX_OUTPUT_BYTES {
                            stdout.extend_from_slice(&out_buf[..n]);
                        }
                    }
                    Err(e) => return Err(CopilotError::Internal(format!("stdout: {e}"))),
                },
                n = stderr_pipe.read(&mut err_buf), if !err_done => match n {
                    Ok(0) => err_done = true,
                    Ok(n) => {
                        if stderr.len() + n <= MAX_OUTPUT_BYTES {
                            stderr.extend_from_slice(&err_buf[..n]);
                        }
                    }
                    Err(e) => return Err(CopilotError::Internal(format!("stderr: {e}"))),
                },
            }
        }
        Ok::<_, CopilotError>((stdout, stderr))
    };

    let (out, err, status) = match timeout(COMPLETION_TIMEOUT, async {
        let (out, err) = collect.await?;
        let status = child
            .wait()
            .await
            .map_err(|e| CopilotError::Internal(format!("wait: {e}")))?;
        Ok::<_, CopilotError>((out, err, status))
    })
    .await
    {
        Ok(r) => r?,
        Err(_elapsed) => {
            warn!("`copilot -p` exceeded {}s, killing", COMPLETION_TIMEOUT.as_secs());
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(CopilotError::Timeout(COMPLETION_TIMEOUT.as_secs()));
        }
    };

    let stdout_str = String::from_utf8_lossy(&out).trim().to_owned();
    let stderr_str = String::from_utf8_lossy(&err).trim().to_owned();

    if !status.success() {
        return Err(CopilotError::NonZeroExit {
            code: status.code(),
            stderr: truncate(&stderr_str, 1000),
        });
    }

    info!(
        len = stdout_str.len(),
        had_stderr = !stderr_str.is_empty(),
        "copilot -p completed"
    );

    Ok(CompleteResponse {
        text: stdout_str,
        diagnostics: if stderr_str.is_empty() {
            None
        } else {
            Some(truncate(&stderr_str, 1000))
        },
    })
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_owned()
    } else {
        format!("{}…", &s[..max])
    }
}

// `_app` is currently unused but kept on the public surface so future
// features (telemetry events, progress streaming) can plumb through.
#[allow(dead_code)]
pub fn touch(_app: &AppHandle) {}
