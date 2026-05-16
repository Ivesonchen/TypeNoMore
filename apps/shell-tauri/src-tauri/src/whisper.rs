//! Local speech-to-text via the bundled whisper.cpp `whisper-server` HTTP
//! sidecar — multi-model edition.
//!
//! ## How models are managed
//!
//! There's a fixed registry of supported models (`MODELS`). Each entry
//! ships with a Hugging Face URL and an approximate byte count we use
//! to validate downloads and drive the settings-panel UI.
//!
//! Models live in two places on disk:
//!
//!   1. Bundled (read-only):  `<resources>/whisper/models/<file>.bin`
//!      Today only `ggml-base.en.bin` ships in the installer, so users
//!      can dictate immediately on first launch.
//!
//!   2. User-downloaded:      `<app-data>/models/<file>.bin`
//!      Anything the user pulls from settings lands here so it survives
//!      app upgrades and doesn't bloat the installer.
//!
//! `resolve_model_file` searches both, preferring the user-downloaded
//! copy (so users can replace a bundled model with a newer download).
//!
//! ## Server lifecycle
//!
//! We spawn exactly one `whisper-server` per active model. Switching
//! models tears the current server down (drop-on-Mutex) and the next
//! `transcribe` call lazily spawns a new one. This is cheap — the
//! kill-on-drop child takes ~50 ms, and the new model loads in a few
//! seconds — but **we do not pre-warm a new server on model change**;
//! the first chunk after a switch will see a cold-start latency similar
//! to first launch.
//!
//! ## Concurrency
//!
//! Everything mutable (active model id, running server handle, in-flight
//! downloads) is behind a single `tokio::sync::Mutex`. Lock hold times
//! are short and the surface is small, so this stays simple instead of
//! sharding into multiple locks.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine;
use futures_util::StreamExt;
use reqwest::multipart;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use thiserror::Error;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tracing::{debug, info, warn};

// ---------------------------------------------------------------------------
// Compute runtime registry
// ---------------------------------------------------------------------------

/// Which whisper.cpp binary stack runs the inference. The model file is
/// the same `.bin` regardless of runtime; only the binary differs.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize,
)]
#[serde(rename_all = "lowercase")]
pub enum ComputeRuntime {
    /// Bundled CPU build. Always available.
    Cpu,
    /// Downloadable CUDA 12.4 build (Windows x64, ~457 MB extracted).
    Cuda,
}

impl ComputeRuntime {
    fn id(self) -> &'static str {
        match self {
            ComputeRuntime::Cpu => "cpu",
            ComputeRuntime::Cuda => "cuda",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        match s {
            "cpu" => Some(ComputeRuntime::Cpu),
            "cuda" => Some(ComputeRuntime::Cuda),
            _ => None,
        }
    }
}

struct RuntimeSpec {
    runtime: ComputeRuntime,
    display_name: &'static str,
    description: &'static str,
    /// `None` for bundled runtimes; `Some(...)` for runtimes that must be
    /// downloaded (and unzipped) into `<app-data>/runtimes/<id>/` at
    /// runtime.
    download: Option<RuntimeDownload>,
}

struct RuntimeDownload {
    /// Direct URL to a `.zip` containing `whisper-server.exe` and DLLs.
    url: &'static str,
    /// Expected zip size in bytes; used for progress + sanity check.
    zip_size_bytes: u64,
}

const RUNTIMES: &[RuntimeSpec] = &[
    RuntimeSpec {
        runtime: ComputeRuntime::Cpu,
        display_name: "CPU (bundled)",
        description: "Bundled with the app. Works everywhere; medium/large models are slow.",
        download: None,
    },
    RuntimeSpec {
        runtime: ComputeRuntime::Cuda,
        display_name: "NVIDIA GPU (CUDA 12.4)",
        description: "5–10× faster on a recent NVIDIA card. ~457 MB download. CUDA 12-compatible driver required (R535+).",
        download: Some(RuntimeDownload {
            url: "https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.4/whisper-cublas-12.4.0-bin-x64.zip",
            zip_size_bytes: 457_024_596,
        }),
    },
];

const DEFAULT_COMPUTE: ComputeRuntime = ComputeRuntime::Cpu;

fn find_runtime_spec(rt: ComputeRuntime) -> Option<&'static RuntimeSpec> {
    RUNTIMES.iter().find(|r| r.runtime == rt)
}

// ---------------------------------------------------------------------------
// Model registry
// ---------------------------------------------------------------------------

/// One row of the supported-models table. Hard-coded — we don't read this
/// from disk so a user can't trick the shell into downloading arbitrary
/// URLs by editing a config file.
#[derive(Debug, Clone)]
struct ModelSpec {
    /// Stable identifier used in the bridge contract and persisted prefs.
    id: &'static str,
    /// On-disk filename. Same name in both the bundled and user-downloaded
    /// folders so callers don't have to care which one resolved.
    filename: &'static str,
    display_name: &'static str,
    /// Short note for the settings UI (size + tradeoff).
    description: &'static str,
    /// Expected file size in bytes; used as a sanity check on downloads
    /// and as the denominator for progress events.
    size_bytes: u64,
    /// Hugging Face mirror. Pinned to the `main` branch of the official
    /// `ggerganov/whisper.cpp` repo so the URL is stable.
    download_url: &'static str,
    /// True if this model is included in the installer (no download needed).
    bundled: bool,
}

const MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "base.en",
        filename: "ggml-base.en.bin",
        display_name: "Base (English) — recommended",
        description: "142 MB · fast on any CPU · good accuracy",
        size_bytes: 147_964_211,
        download_url:
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin?download=true",
        bundled: true,
    },
    ModelSpec {
        id: "small.en",
        filename: "ggml-small.en.bin",
        display_name: "Small (English)",
        description: "466 MB · noticeably better accuracy · still fast",
        // From https://huggingface.co/ggerganov/whisper.cpp
        size_bytes: 487_601_967,
        download_url:
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.en.bin?download=true",
        bundled: false,
    },
    ModelSpec {
        id: "medium.en",
        filename: "ggml-medium.en.bin",
        display_name: "Medium (English)",
        description: "1.5 GB · near-large quality at ~3× the speed of large",
        size_bytes: 1_533_763_059,
        download_url:
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.en.bin?download=true",
        bundled: false,
    },
    ModelSpec {
        id: "large-v3",
        filename: "ggml-large-v3.bin",
        display_name: "Large v3 (multilingual)",
        description: "3.1 GB · best accuracy · supports 100+ languages · slow on CPU",
        size_bytes: 3_094_623_691,
        download_url:
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin?download=true",
        bundled: false,
    },
];

const DEFAULT_MODEL_ID: &str = "base.en";
const ACTIVE_MODEL_FILE: &str = "whisper-active-model.json";
const DOWNLOAD_PROGRESS_EVENT: &str = "whisper://download-progress";

fn find_spec(id: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|m| m.id == id)
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(60);
const SERVER_READY_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_INPUT_BYTES: usize = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum WhisperError {
    #[error("Whisper binary not found: {0}")]
    BinaryNotFound(String),

    #[error("Model '{0}' is not in the supported registry")]
    UnknownModel(String),

    #[error("Model '{0}' is not installed. Download it from settings first.")]
    ModelNotInstalled(String),

    #[error("Compute runtime '{0}' is not in the supported registry")]
    UnknownRuntime(String),

    #[error("Compute runtime '{0}' is not installed. Download it from settings first.")]
    RuntimeNotInstalled(String),

    #[error("Audio payload too large ({size} bytes, max {max})")]
    InputTooLarge { size: usize, max: usize },

    #[error("Invalid audio payload: {0}")]
    InvalidInput(String),

    #[error("Failed to spawn whisper-server: {0}")]
    Spawn(String),

    #[error("whisper-server returned status {status}: {body}")]
    ServerError { status: u16, body: String },

    #[error("whisper-server transport error: {0}")]
    Transport(String),

    #[error("whisper-server did not become ready within {0}s")]
    NotReady(u64),

    #[error("Request to whisper-server timed out after {0}s")]
    Timeout(u64),

    #[error("Download failed: {0}")]
    DownloadFailed(String),

    #[error("A download for this asset is already in progress")]
    DownloadInProgress,

    #[error("Zip extraction failed: {0}")]
    ExtractFailed(String),

    #[error("I/O error: {0}")]
    Io(String),
}

impl serde::Serialize for WhisperError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("WhisperError", 2)?;
        let kind = match self {
            WhisperError::BinaryNotFound(_) => "BinaryNotFound",
            WhisperError::UnknownModel(_) => "UnknownModel",
            WhisperError::ModelNotInstalled(_) => "ModelNotInstalled",
            WhisperError::UnknownRuntime(_) => "UnknownRuntime",
            WhisperError::RuntimeNotInstalled(_) => "RuntimeNotInstalled",
            WhisperError::InputTooLarge { .. } => "InputTooLarge",
            WhisperError::InvalidInput(_) => "InvalidInput",
            WhisperError::Spawn(_) => "Spawn",
            WhisperError::ServerError { .. } => "ServerError",
            WhisperError::Transport(_) => "Transport",
            WhisperError::NotReady(_) => "NotReady",
            WhisperError::Timeout(_) => "Timeout",
            WhisperError::DownloadFailed(_) => "DownloadFailed",
            WhisperError::DownloadInProgress => "DownloadInProgress",
            WhisperError::ExtractFailed(_) => "ExtractFailed",
            WhisperError::Io(_) => "Io",
        };
        s.serialize_field("kind", kind)?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

// ---------------------------------------------------------------------------
// Public IPC types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeRequest {
    pub pcm_base64: String,
    pub sample_rate: u32,
    #[serde(default)]
    pub language: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeResponse {
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WhisperStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_model_path: Option<String>,
    pub active_model_id: String,
    pub active_compute: String,
    pub server_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    pub description: String,
    pub size_bytes: u64,
    pub bundled: bool,
    pub installed: bool,
    pub downloading: bool,
    pub is_active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ComputeInfo {
    /// Stable id (`"cpu"` / `"cuda"`).
    pub id: String,
    pub display_name: String,
    pub description: String,
    /// `true` if no download is required (e.g. CPU is bundled).
    pub bundled: bool,
    pub installed: bool,
    pub downloading: bool,
    pub is_active: bool,
    /// Size of the zip download in bytes. `0` for bundled runtimes.
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    /// `"model"` or `"runtime"`.
    pub kind: &'static str,
    /// Model id (e.g. `"medium.en"`) or runtime id (e.g. `"cuda"`).
    pub asset_id: String,
    pub bytes_downloaded: u64,
    pub total_bytes: u64,
    pub phase: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

struct WhisperServer {
    port: u16,
    client: reqwest::Client,
    /// Held purely to keep the child alive — drop kills via `kill_on_drop`.
    _child: Child,
    /// Model + runtime this server was spawned with. Used to detect
    /// "wait, the user already switched something" without holding the
    /// outer mutex.
    model_id: String,
    compute: ComputeRuntime,
}

struct Inner {
    server: Option<Arc<WhisperServer>>,
    active_model_id: String,
    active_compute: ComputeRuntime,
    /// Set of asset ids currently being downloaded (models *or* runtimes).
    /// Runtime ids are prefixed with `"runtime:"` so we don't collide with
    /// a hypothetical model named `"cuda"`.
    downloading: std::collections::HashSet<String>,
}

pub struct WhisperService {
    app: AppHandle,
    inner: Arc<Mutex<Inner>>,
}

impl WhisperService {
    pub fn new(app: AppHandle) -> Self {
        let (active_model_id, active_compute) = read_active_pref(&app)
            .unwrap_or_else(|| (DEFAULT_MODEL_ID.to_string(), DEFAULT_COMPUTE));
        Self {
            app,
            inner: Arc::new(Mutex::new(Inner {
                server: None,
                active_model_id,
                active_compute,
                downloading: Default::default(),
            })),
        }
    }

    // ----- status / list -----

    pub async fn status(&self) -> WhisperStatus {
        let inner = self.inner.lock().await;
        let active_id = inner.active_model_id.clone();
        let active_compute = inner.active_compute;
        let server_ready = inner
            .server
            .as_ref()
            .map(|s| s.model_id == active_id && s.compute == active_compute)
            .unwrap_or(false);
        drop(inner);

        let bin_res = resolve_binary(&self.app, active_compute);
        let spec = find_spec(&active_id);
        let model_path = spec.and_then(|s| find_model_file(&self.app, s));

        let mut errors = Vec::new();
        if let Err(e) = &bin_res {
            errors.push(format!("binary: {e}"));
        }
        if spec.is_none() {
            errors.push(format!("unknown model id '{active_id}'"));
        } else if model_path.is_none() {
            errors.push(format!(
                "model '{active_id}' is not installed (download from settings)"
            ));
        }

        WhisperStatus {
            available: bin_res.is_ok() && model_path.is_some(),
            binary_path: bin_res.ok().map(|p| p.display().to_string()),
            active_model_path: model_path.as_ref().map(|p| p.display().to_string()),
            active_model_id: active_id,
            active_compute: active_compute.id().to_string(),
            server_ready,
            error: if errors.is_empty() {
                None
            } else {
                Some(errors.join("; "))
            },
        }
    }

    pub async fn list_models(&self) -> Vec<ModelInfo> {
        let inner = self.inner.lock().await;
        let active_id = inner.active_model_id.clone();
        let downloading = inner.downloading.clone();
        drop(inner);

        MODELS
            .iter()
            .map(|spec| {
                let installed_path = find_model_file(&self.app, spec);
                ModelInfo {
                    id: spec.id.to_string(),
                    display_name: spec.display_name.to_string(),
                    description: spec.description.to_string(),
                    size_bytes: spec.size_bytes,
                    bundled: spec.bundled,
                    installed: installed_path.is_some(),
                    downloading: downloading.contains(spec.id),
                    is_active: spec.id == active_id,
                    installed_path: installed_path.map(|p| p.display().to_string()),
                }
            })
            .collect()
    }

    // ----- active model -----

    pub async fn set_active_model(&self, id: String) -> Result<(), WhisperError> {
        let spec = find_spec(&id).ok_or_else(|| WhisperError::UnknownModel(id.clone()))?;
        if find_model_file(&self.app, spec).is_none() {
            return Err(WhisperError::ModelNotInstalled(id));
        }

        let mut inner = self.inner.lock().await;
        if inner.active_model_id == id {
            return Ok(());
        }
        inner.active_model_id = id.clone();
        // Drop the running server (if any). Next transcribe() will spawn
        // a fresh one with the new model. Cheap; kill_on_drop is ~50 ms.
        if let Some(prev) = inner.server.take() {
            info!(
                "tearing down whisper-server (model={}) for switch to {id}",
                prev.model_id
            );
            // Letting the Arc drop here only works if we hold the last
            // reference. We do, because we just `take()`'d it out and the
            // only other holders are transient `transcribe` callers that
            // also store an Arc — those clones go away when the call
            // returns. Worst case: an in-flight chunk finishes against
            // the old server while we boot the new one. Tolerable.
            drop(prev);
        }
        drop(inner);

        if let Err(e) = write_active_pref(&self.app, &id, None) {
            warn!("failed to persist active model id: {e}");
        }
        info!("active whisper model set to '{id}'");
        Ok(())
    }

    // ----- active compute -----

    pub async fn list_compute_modes(&self) -> Vec<ComputeInfo> {
        let inner = self.inner.lock().await;
        let active = inner.active_compute;
        let downloading = inner.downloading.clone();
        drop(inner);

        RUNTIMES
            .iter()
            .map(|spec| ComputeInfo {
                id: spec.runtime.id().to_string(),
                display_name: spec.display_name.to_string(),
                description: spec.description.to_string(),
                bundled: spec.download.is_none(),
                installed: resolve_binary(&self.app, spec.runtime).is_ok(),
                downloading: downloading.contains(&runtime_download_id(spec.runtime)),
                is_active: spec.runtime == active,
                size_bytes: spec.download.as_ref().map(|d| d.zip_size_bytes).unwrap_or(0),
            })
            .collect()
    }

    pub async fn set_active_compute(&self, id: String) -> Result<(), WhisperError> {
        let runtime = ComputeRuntime::parse(&id)
            .ok_or_else(|| WhisperError::UnknownRuntime(id.clone()))?;
        if resolve_binary(&self.app, runtime).is_err() {
            return Err(WhisperError::RuntimeNotInstalled(id));
        }

        let mut inner = self.inner.lock().await;
        if inner.active_compute == runtime {
            return Ok(());
        }
        inner.active_compute = runtime;
        if let Some(prev) = inner.server.take() {
            info!(
                "tearing down whisper-server (model={} compute={}) for compute switch to {}",
                prev.model_id,
                prev.compute.id(),
                runtime.id()
            );
            drop(prev);
        }
        let model_id = inner.active_model_id.clone();
        drop(inner);

        if let Err(e) = write_active_pref(&self.app, &model_id, Some(runtime)) {
            warn!("failed to persist active compute: {e}");
        }
        info!("active compute set to '{}'", runtime.id());
        Ok(())
    }

    // ----- transcribe -----

    pub async fn transcribe(
        &self,
        req: TranscribeRequest,
    ) -> Result<TranscribeResponse, WhisperError> {
        if req.pcm_base64.len() > MAX_INPUT_BYTES {
            return Err(WhisperError::InputTooLarge {
                size: req.pcm_base64.len(),
                max: MAX_INPUT_BYTES,
            });
        }

        let pcm = base64::engine::general_purpose::STANDARD
            .decode(req.pcm_base64.as_bytes())
            .map_err(|e| WhisperError::InvalidInput(format!("base64: {e}")))?;
        if pcm.len() % 2 != 0 {
            return Err(WhisperError::InvalidInput(
                "PCM byte length is not aligned to int16".into(),
            ));
        }
        if pcm.is_empty() {
            return Ok(TranscribeResponse {
                text: String::new(),
            });
        }
        if req.sample_rate == 0 {
            return Err(WhisperError::InvalidInput(
                "sample_rate must be > 0".into(),
            ));
        }

        let server = self.ensure_server().await?;
        let language = normalize_language(req.language.as_deref());
        let wav = build_wav(&pcm, req.sample_rate);
        post_inference(&server, wav, &language).await
    }

    /// Bring the persistent `whisper-server` up if it isn't already, or
    /// if the user has switched to a different model since.
    async fn ensure_server(&self) -> Result<Arc<WhisperServer>, WhisperError> {
        let mut guard = self.inner.lock().await;
        let active_id = guard.active_model_id.clone();
        let active_compute = guard.active_compute;
        if let Some(s) = guard.server.as_ref() {
            if s.model_id == active_id && s.compute == active_compute {
                return Ok(s.clone());
            }
            // Model or runtime changed; drop the stale server before
            // starting the new one.
            guard.server = None;
        }

        let binary = resolve_binary(&self.app, active_compute)
            .map_err(WhisperError::BinaryNotFound)?;
        let spec = find_spec(&active_id)
            .ok_or_else(|| WhisperError::UnknownModel(active_id.clone()))?;
        let model_path = find_model_file(&self.app, spec)
            .ok_or_else(|| WhisperError::ModelNotInstalled(active_id.clone()))?;

        let port = pick_free_port()
            .await
            .map_err(|e| WhisperError::Spawn(e.to_string()))?;
        let threads = recommended_threads();

        info!(
            "spawning whisper-server (model={active_id} compute={} port={port} threads={threads} binary={} path={})",
            active_compute.id(),
            binary.display(),
            model_path.display()
        );

        let mut cmd = Command::new(&binary);
        cmd.arg("-m")
            .arg(&model_path)
            .arg("--host")
            .arg("127.0.0.1")
            .arg("--port")
            .arg(port.to_string())
            .arg("-t")
            .arg(threads.to_string())
            // Greedy decode: beam-size 1, best-of 1, no temperature fallback.
            .arg("-bs")
            .arg("1")
            .arg("-bo")
            .arg("1")
            .arg("-nf")
            .arg("-sns")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| WhisperError::Spawn(e.to_string()))?;

        if let Some(stdout) = child.stdout.take() {
            tokio::spawn(async move {
                let mut reader = tokio::io::BufReader::new(stdout).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    debug!("[whisper-server stdout] {line}");
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut reader = tokio::io::BufReader::new(stderr).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    debug!("[whisper-server stderr] {line}");
                }
            });
        }

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| WhisperError::Transport(e.to_string()))?;

        // Drop the guard while we wait — model loads for large-v3 can
        // take ~30 s and we don't want to block other lock holders.
        let model_id_for_server = active_id.clone();
        let compute_for_server = active_compute;
        drop(guard);
        wait_for_ready(&client, port).await?;
        info!(
            "whisper-server ready on http://127.0.0.1:{port} (model={active_id} compute={})",
            active_compute.id()
        );

        let mut guard = self.inner.lock().await;
        // While we were waiting, the user might have switched models
        // or runtimes again. Re-check both.
        if guard.active_model_id != active_id || guard.active_compute != active_compute {
            warn!(
                "whisper-server started for '{active_id}'/{} but active is now '{}'/{}; discarding",
                active_compute.id(),
                guard.active_model_id,
                guard.active_compute.id(),
            );
            return Err(WhisperError::Spawn(
                "model or runtime changed during server startup".into(),
            ));
        }
        let server = Arc::new(WhisperServer {
            port,
            client,
            _child: child,
            model_id: model_id_for_server,
            compute: compute_for_server,
        });
        guard.server = Some(server.clone());
        Ok(server)
    }

    // ----- downloads -----

    pub async fn download_model(&self, id: String) -> Result<(), WhisperError> {
        let spec = find_spec(&id).ok_or_else(|| WhisperError::UnknownModel(id.clone()))?;
        // Already-installed (bundled) models can't be re-downloaded — we
        // can't write to the bundled `resources/` directory at runtime,
        // and there's no reason to.
        if spec.bundled && find_model_file(&self.app, spec).is_some() {
            return Ok(());
        }

        // Mark as downloading so list_models reflects the state.
        {
            let mut guard = self.inner.lock().await;
            if !guard.downloading.insert(id.clone()) {
                return Err(WhisperError::DownloadInProgress);
            }
        }

        let result = self.download_inner(spec).await;

        {
            let mut guard = self.inner.lock().await;
            guard.downloading.remove(&id);
        }

        match &result {
            Ok(()) => {
                self.emit_progress(&DownloadProgress {
                    kind: "model",
                    asset_id: id.clone(),
                    bytes_downloaded: spec.size_bytes,
                    total_bytes: spec.size_bytes,
                    phase: "completed",
                    error: None,
                });
            }
            Err(e) => {
                self.emit_progress(&DownloadProgress {
                    kind: "model",
                    asset_id: id.clone(),
                    bytes_downloaded: 0,
                    total_bytes: spec.size_bytes,
                    phase: "failed",
                    error: Some(e.to_string()),
                });
            }
        }

        result
    }

    async fn download_inner(&self, spec: &'static ModelSpec) -> Result<(), WhisperError> {
        let dest_dir = user_models_dir(&self.app)
            .map_err(|e| WhisperError::Io(format!("resolve app data dir: {e}")))?;
        tokio::fs::create_dir_all(&dest_dir)
            .await
            .map_err(|e| WhisperError::Io(format!("create app data dir: {e}")))?;
        let dest = dest_dir.join(spec.filename);
        let tmp = dest.with_extension("bin.part");
        // Wipe any stale partial from a previous interrupted attempt.
        let _ = tokio::fs::remove_file(&tmp).await;

        info!(
            "downloading model '{}' from {} → {}",
            spec.id,
            spec.download_url,
            dest.display()
        );

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| WhisperError::Transport(e.to_string()))?;

        let resp = client
            .get(spec.download_url)
            .send()
            .await
            .map_err(|e| WhisperError::DownloadFailed(format!("HEAD: {e}")))?;
        if !resp.status().is_success() {
            return Err(WhisperError::DownloadFailed(format!(
                "HTTP {} from {}",
                resp.status(),
                spec.download_url
            )));
        }

        let total = resp.content_length().unwrap_or(spec.size_bytes);
        let mut file = tokio::fs::File::create(&tmp)
            .await
            .map_err(|e| WhisperError::Io(format!("open temp: {e}")))?;

        let mut stream = resp.bytes_stream();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();
        const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

        self.emit_progress(&DownloadProgress {
            kind: "model",
            asset_id: spec.id.to_string(),
            bytes_downloaded: 0,
            total_bytes: total,
            phase: "downloading",
            error: None,
        });

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| WhisperError::DownloadFailed(e.to_string()))?;
            file.write_all(&bytes)
                .await
                .map_err(|e| WhisperError::Io(format!("write: {e}")))?;
            downloaded += bytes.len() as u64;

            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                self.emit_progress(&DownloadProgress {
                    kind: "model",
                    asset_id: spec.id.to_string(),
                    bytes_downloaded: downloaded,
                    total_bytes: total,
                    phase: "downloading",
                    error: None,
                });
                last_emit = Instant::now();
            }
        }

        file.sync_all()
            .await
            .map_err(|e| WhisperError::Io(format!("sync: {e}")))?;
        drop(file);

        // Final sanity check: the file should be within 5% of the expected
        // size. Catches truncated downloads and HTML error pages.
        let actual = tokio::fs::metadata(&tmp)
            .await
            .map_err(|e| WhisperError::Io(format!("stat: {e}")))?
            .len();
        let tolerance = spec.size_bytes / 20;
        if actual + tolerance < spec.size_bytes || actual > spec.size_bytes + tolerance {
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(WhisperError::DownloadFailed(format!(
                "size mismatch: got {actual} bytes, expected ~{} (±5%)",
                spec.size_bytes
            )));
        }

        tokio::fs::rename(&tmp, &dest)
            .await
            .map_err(|e| WhisperError::Io(format!("rename: {e}")))?;
        info!("model '{}' installed at {}", spec.id, dest.display());
        Ok(())
    }

    // ----- compute runtime downloads -----

    pub async fn download_compute_runtime(&self, id: String) -> Result<(), WhisperError> {
        let runtime = ComputeRuntime::parse(&id)
            .ok_or_else(|| WhisperError::UnknownRuntime(id.clone()))?;
        let spec = find_runtime_spec(runtime)
            .ok_or_else(|| WhisperError::UnknownRuntime(id.clone()))?;
        // Bundled runtimes can't be downloaded.
        let dl = spec.download.as_ref().ok_or_else(|| {
            WhisperError::DownloadFailed(format!("'{id}' is bundled and not downloadable"))
        })?;

        let asset_key = runtime_download_id(runtime);
        {
            let mut guard = self.inner.lock().await;
            if !guard.downloading.insert(asset_key.clone()) {
                return Err(WhisperError::DownloadInProgress);
            }
        }

        let result = self.download_runtime_inner(runtime, dl).await;

        {
            let mut guard = self.inner.lock().await;
            guard.downloading.remove(&asset_key);
        }

        match &result {
            Ok(()) => self.emit_progress(&DownloadProgress {
                kind: "runtime",
                asset_id: runtime.id().to_string(),
                bytes_downloaded: dl.zip_size_bytes,
                total_bytes: dl.zip_size_bytes,
                phase: "completed",
                error: None,
            }),
            Err(e) => self.emit_progress(&DownloadProgress {
                kind: "runtime",
                asset_id: runtime.id().to_string(),
                bytes_downloaded: 0,
                total_bytes: dl.zip_size_bytes,
                phase: "failed",
                error: Some(e.to_string()),
            }),
        }

        result
    }

    async fn download_runtime_inner(
        &self,
        runtime: ComputeRuntime,
        dl: &RuntimeDownload,
    ) -> Result<(), WhisperError> {
        let dest_dir = runtime_install_dir(&self.app, runtime)
            .map_err(|e| WhisperError::Io(format!("resolve runtime dir: {e}")))?;

        // Download into a temp file inside the parent of the install dir
        // so it ends up on the same filesystem (rename is atomic).
        let parent = dest_dir.parent().unwrap_or(Path::new("."));
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| WhisperError::Io(format!("create runtime parent: {e}")))?;
        let tmp_zip = parent.join(format!("{}-download.zip", runtime.id()));
        let _ = tokio::fs::remove_file(&tmp_zip).await;

        info!(
            "downloading compute runtime '{}' from {} → {}",
            runtime.id(),
            dl.url,
            tmp_zip.display()
        );

        let client = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| WhisperError::Transport(e.to_string()))?;
        let resp = client
            .get(dl.url)
            .send()
            .await
            .map_err(|e| WhisperError::DownloadFailed(format!("HEAD: {e}")))?;
        if !resp.status().is_success() {
            return Err(WhisperError::DownloadFailed(format!(
                "HTTP {} from {}",
                resp.status(),
                dl.url
            )));
        }

        let total = resp.content_length().unwrap_or(dl.zip_size_bytes);
        let mut file = tokio::fs::File::create(&tmp_zip)
            .await
            .map_err(|e| WhisperError::Io(format!("open temp zip: {e}")))?;

        let mut stream = resp.bytes_stream();
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();
        const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

        self.emit_progress(&DownloadProgress {
            kind: "runtime",
            asset_id: runtime.id().to_string(),
            bytes_downloaded: 0,
            total_bytes: total,
            phase: "downloading",
            error: None,
        });

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| WhisperError::DownloadFailed(e.to_string()))?;
            file.write_all(&bytes)
                .await
                .map_err(|e| WhisperError::Io(format!("write: {e}")))?;
            downloaded += bytes.len() as u64;
            if last_emit.elapsed() >= PROGRESS_INTERVAL {
                self.emit_progress(&DownloadProgress {
                    kind: "runtime",
                    asset_id: runtime.id().to_string(),
                    bytes_downloaded: downloaded,
                    total_bytes: total,
                    phase: "downloading",
                    error: None,
                });
                last_emit = Instant::now();
            }
        }
        file.sync_all()
            .await
            .map_err(|e| WhisperError::Io(format!("sync: {e}")))?;
        drop(file);

        let actual = tokio::fs::metadata(&tmp_zip)
            .await
            .map_err(|e| WhisperError::Io(format!("stat: {e}")))?
            .len();
        let tolerance = dl.zip_size_bytes / 20;
        if actual + tolerance < dl.zip_size_bytes || actual > dl.zip_size_bytes + tolerance {
            let _ = tokio::fs::remove_file(&tmp_zip).await;
            return Err(WhisperError::DownloadFailed(format!(
                "size mismatch: got {actual} bytes, expected ~{} (±5%)",
                dl.zip_size_bytes
            )));
        }

        // Extract synchronously inside spawn_blocking — the `zip` crate is
        // blocking. ~457 MB extracts in ~3-5 s on a fast disk.
        info!("extracting {} → {}", tmp_zip.display(), dest_dir.display());
        let tmp_zip_clone = tmp_zip.clone();
        let dest_dir_clone = dest_dir.clone();
        tokio::task::spawn_blocking(move || extract_zip(&tmp_zip_clone, &dest_dir_clone))
            .await
            .map_err(|e| WhisperError::ExtractFailed(format!("join: {e}")))?
            .map_err(WhisperError::ExtractFailed)?;

        // Sanity check: the marker binary must exist.
        let marker = dest_dir.join(server_binary_filename());
        if !marker.is_file() {
            return Err(WhisperError::ExtractFailed(format!(
                "expected {} after extraction, but it's missing",
                marker.display()
            )));
        }
        let _ = tokio::fs::remove_file(&tmp_zip).await;
        info!(
            "compute runtime '{}' installed at {}",
            runtime.id(),
            dest_dir.display()
        );
        Ok(())
    }

    fn emit_progress(&self, p: &DownloadProgress) {
        if let Err(e) = self.app.emit(DOWNLOAD_PROGRESS_EVENT, p) {
            debug!("failed to emit download progress: {e}");
        }
    }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct InferenceJson {
    text: String,
}

async fn post_inference(
    server: &WhisperServer,
    wav: Vec<u8>,
    language: &str,
) -> Result<TranscribeResponse, WhisperError> {
    let url = format!("http://127.0.0.1:{}/inference", server.port);

    let bytes_len = wav.len();
    let part = multipart::Part::bytes(wav)
        .file_name("audio.wav")
        .mime_str("audio/wav")
        .map_err(|e| WhisperError::Transport(e.to_string()))?;
    let form = multipart::Form::new()
        .part("file", part)
        .text("response_format", "json")
        .text("language", language.to_string())
        .text("temperature", "0.0");

    let t0 = Instant::now();
    let fut = server.client.post(&url).multipart(form).send();
    let resp = match tokio::time::timeout(TRANSCRIBE_TIMEOUT, fut).await {
        Ok(r) => r.map_err(|e| WhisperError::Transport(e.to_string()))?,
        Err(_) => return Err(WhisperError::Timeout(TRANSCRIBE_TIMEOUT.as_secs())),
    };

    let status = resp.status();
    if !status.is_success() {
        let body = resp
            .text()
            .await
            .unwrap_or_else(|e| format!("<failed to read body: {e}>"));
        return Err(WhisperError::ServerError {
            status: status.as_u16(),
            body: body.chars().take(2048).collect(),
        });
    }

    let json: InferenceJson = resp
        .json()
        .await
        .map_err(|e| WhisperError::Transport(format!("json decode: {e}")))?;
    let text = json.text.trim().to_string();
    info!(
        "whisper-server ok in {}ms (model={}): {} wav bytes in, {} chars out, text={:?}",
        t0.elapsed().as_millis(),
        server.model_id,
        bytes_len,
        text.len(),
        text.chars().take(200).collect::<String>(),
    );
    Ok(TranscribeResponse { text })
}

async fn wait_for_ready(client: &reqwest::Client, port: u16) -> Result<(), WhisperError> {
    let url = format!("http://127.0.0.1:{port}/");
    let deadline = Instant::now() + SERVER_READY_TIMEOUT;
    let mut logged = false;
    loop {
        if let Ok(_) = client.get(&url).send().await {
            return Ok(());
        } else if !logged {
            debug!("waiting for whisper-server on port {port}");
            logged = true;
        }
        if Instant::now() > deadline {
            return Err(WhisperError::NotReady(SERVER_READY_TIMEOUT.as_secs()));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

async fn pick_free_port() -> std::io::Result<u16> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

fn recommended_threads() -> usize {
    let n = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4);
    n.saturating_sub(1).clamp(2, 12)
}

fn normalize_language(input: Option<&str>) -> String {
    match input {
        Some(s) if !s.is_empty() => s
            .split(|c: char| c == '-' || c == '_')
            .next()
            .unwrap_or("en")
            .to_ascii_lowercase(),
        _ => "en".to_string(),
    }
}

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

fn server_binary_filename() -> &'static str {
    if cfg!(target_os = "windows") {
        "whisper-server.exe"
    } else {
        "whisper-server"
    }
}

/// Returns the absolute path to the `whisper-server` binary for the given
/// runtime. CPU resolves to the bundled `resources/whisper/` dir; CUDA
/// resolves to `<app-data>/runtimes/cuda/` where `download_compute_runtime`
/// extracts the cublas zip.
fn resolve_binary(app: &AppHandle, runtime: ComputeRuntime) -> Result<PathBuf, String> {
    let bin = server_binary_filename();

    match runtime {
        ComputeRuntime::Cpu => {
            let mut candidates: Vec<PathBuf> = Vec::new();
            if let Ok(exe) = std::env::current_exe() {
                if let Some(exe_dir) = exe.parent() {
                    candidates.push(exe_dir.join("resources").join("whisper").join(bin));
                    candidates.push(
                        exe_dir
                            .join("..")
                            .join("Resources")
                            .join("whisper")
                            .join(bin),
                    );
                }
            }
            let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            candidates.push(manifest_dir.join("resources").join("whisper").join(bin));
            pick_existing_path(&candidates)
        }
        ComputeRuntime::Cuda => {
            let dir = runtime_install_dir(app, runtime)?;
            let path = dir.join(bin);
            if path.is_file() {
                Ok(path)
            } else {
                Err(format!(
                    "CUDA runtime not installed; expected {}",
                    path.display()
                ))
            }
        }
    }
}

fn pick_existing_path(candidates: &[PathBuf]) -> Result<PathBuf, String> {
    for p in candidates {
        debug!("checking whisper binary candidate: {}", p.display());
        if p.is_file() {
            return Ok(p.clone());
        }
    }
    Err(format!(
        "searched:\n  - {}",
        candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join("\n  - ")
    ))
}

/// Returns the first existing copy of `<spec.filename>`. We prefer a
/// user-downloaded file over the bundled one so a freshly downloaded
/// `large-v3` always wins over the bundled `base.en`.
fn find_model_file(app: &AppHandle, spec: &ModelSpec) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(dir) = user_models_dir(app) {
        candidates.push(dir.join(spec.filename));
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(
                exe_dir
                    .join("resources")
                    .join("whisper")
                    .join("models")
                    .join(spec.filename),
            );
            candidates.push(
                exe_dir
                    .join("..")
                    .join("Resources")
                    .join("whisper")
                    .join("models")
                    .join(spec.filename),
            );
        }
    }

    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(
        manifest_dir
            .join("resources")
            .join("whisper")
            .join("models")
            .join(spec.filename),
    );

    candidates.into_iter().find(|p| p.is_file())
}

fn user_models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("models"))
        .map_err(|e| e.to_string())
}

/// Where a downloadable compute runtime gets unzipped.
fn runtime_install_dir(app: &AppHandle, runtime: ComputeRuntime) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join("runtimes").join(runtime.id()))
        .map_err(|e| e.to_string())
}

/// Inserted into `Inner.downloading` to disambiguate runtime downloads
/// from model downloads. Models use their plain id ("base.en"), runtimes
/// use the prefixed form ("runtime:cuda").
fn runtime_download_id(runtime: ComputeRuntime) -> String {
    format!("runtime:{}", runtime.id())
}

fn pref_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|p| p.join(ACTIVE_MODEL_FILE))
        .map_err(|e| e.to_string())
}

#[derive(Debug, Serialize, Deserialize)]
struct ActivePref {
    #[serde(rename = "activeModel")]
    active_model: String,
    /// Optional for backward compat with older pref files that only stored
    /// the model id.
    #[serde(rename = "activeCompute", default, skip_serializing_if = "Option::is_none")]
    active_compute: Option<String>,
}

fn read_active_pref(app: &AppHandle) -> Option<(String, ComputeRuntime)> {
    let path = pref_file_path(app).ok()?;
    let raw = std::fs::read_to_string(&path).ok()?;
    let parsed: ActivePref = serde_json::from_str(&raw).ok()?;
    if find_spec(&parsed.active_model).is_none() {
        return None;
    }
    let compute = parsed
        .active_compute
        .as_deref()
        .and_then(ComputeRuntime::parse)
        .unwrap_or(DEFAULT_COMPUTE);
    Some((parsed.active_model, compute))
}

/// Write the active prefs. Pass `None` for `compute` to preserve the
/// previously-saved value (useful when only the model changes).
fn write_active_pref(
    app: &AppHandle,
    model_id: &str,
    compute: Option<ComputeRuntime>,
) -> Result<(), String> {
    let path = pref_file_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    // Preserve existing compute when only updating model id.
    let preserved_compute = compute.or_else(|| {
        read_active_pref(app).map(|(_m, c)| c).or(Some(DEFAULT_COMPUTE))
    });
    let pref = ActivePref {
        active_model: model_id.to_string(),
        active_compute: preserved_compute.map(|c| c.id().to_string()),
    };
    let json = serde_json::to_string_pretty(&pref).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())
}

/// Extracts a zip archive into `dest_dir`. Skips directory entries (we
/// create them on demand) and zip-slip-protects against entries that try
/// to escape the destination.
///
/// Blocking — call inside `tokio::task::spawn_blocking`.
fn extract_zip(zip_path: &Path, dest_dir: &Path) -> Result<(), String> {
    use std::fs;
    use std::io;

    let file = fs::File::open(zip_path).map_err(|e| format!("open zip: {e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|e| format!("read zip: {e}"))?;

    fs::create_dir_all(dest_dir).map_err(|e| format!("create dest: {e}"))?;
    let dest_canon = dest_dir
        .canonicalize()
        .map_err(|e| format!("canonicalize dest: {e}"))?;

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("read entry {i}: {e}"))?;
        let Some(rel) = entry.enclosed_name() else {
            return Err(format!(
                "zip entry {} has an unsafe path",
                entry.name()
            ));
        };
        // Some whisper.cpp release zips have a single top-level directory
        // (e.g. `whisper-cublas-12.4.0-bin-x64/...`); flatten it by
        // stripping the first component when it's a directory we wouldn't
        // want as part of the install path.
        let stripped: PathBuf = {
            let comps: Vec<_> = rel.components().collect();
            if comps.len() > 1 {
                comps[1..].iter().collect()
            } else {
                rel.to_path_buf()
            }
        };
        if stripped.as_os_str().is_empty() {
            continue;
        }
        let out_path = dest_dir.join(&stripped);

        // Zip-slip guard.
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir: {e}"))?;
        }
        let parent_canon = out_path
            .parent()
            .and_then(|p| p.canonicalize().ok())
            .unwrap_or_else(|| dest_canon.clone());
        if !parent_canon.starts_with(&dest_canon) {
            return Err(format!(
                "zip entry tries to escape destination: {}",
                rel.display()
            ));
        }

        if entry.is_dir() {
            fs::create_dir_all(&out_path).map_err(|e| format!("mkdir: {e}"))?;
            continue;
        }

        let mut out = fs::File::create(&out_path).map_err(|e| format!("create: {e}"))?;
        io::copy(&mut entry, &mut out).map_err(|e| format!("copy: {e}"))?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// WAV encoding (unchanged)
// ---------------------------------------------------------------------------

fn build_wav(pcm: &[u8], sample_rate: u32) -> Vec<u8> {
    let channels: u16 = 1;
    let bits_per_sample: u16 = 16;
    let byte_rate = sample_rate * u32::from(channels) * u32::from(bits_per_sample) / 8;
    let block_align = channels * bits_per_sample / 8;
    let data_size = pcm.len() as u32;
    let chunk_size = 36 + data_size;

    let mut buf = Vec::with_capacity(44 + pcm.len());
    buf.extend_from_slice(b"RIFF");
    buf.extend_from_slice(&chunk_size.to_le_bytes());
    buf.extend_from_slice(b"WAVE");
    buf.extend_from_slice(b"fmt ");
    buf.extend_from_slice(&16u32.to_le_bytes());
    buf.extend_from_slice(&1u16.to_le_bytes());
    buf.extend_from_slice(&channels.to_le_bytes());
    buf.extend_from_slice(&sample_rate.to_le_bytes());
    buf.extend_from_slice(&byte_rate.to_le_bytes());
    buf.extend_from_slice(&block_align.to_le_bytes());
    buf.extend_from_slice(&bits_per_sample.to_le_bytes());
    buf.extend_from_slice(b"data");
    buf.extend_from_slice(&data_size.to_le_bytes());
    buf.extend_from_slice(pcm);
    buf
}

// Keep the import wired; some toolchain variants warn otherwise.
#[allow(dead_code)]
fn _path_imports_kept_alive(_p: &Path) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_header_is_well_formed() {
        let pcm = vec![0u8; 8];
        let wav = build_wav(&pcm, 16_000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(&wav[12..16], b"fmt ");
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(u32::from_le_bytes([wav[4], wav[5], wav[6], wav[7]]), 44);
        assert_eq!(u32::from_le_bytes([wav[40], wav[41], wav[42], wav[43]]), 8);
        assert_eq!(
            u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
            16_000
        );
    }

    #[test]
    fn normalize_language_strips_region() {
        assert_eq!(normalize_language(Some("en-US")), "en");
        assert_eq!(normalize_language(Some("zh_CN")), "zh");
        assert_eq!(normalize_language(Some("en")), "en");
        assert_eq!(normalize_language(Some("")), "en");
        assert_eq!(normalize_language(None), "en");
    }

    #[test]
    fn registry_has_required_models() {
        for required in ["base.en", "small.en", "medium.en", "large-v3"] {
            assert!(
                find_spec(required).is_some(),
                "model '{required}' should be in registry"
            );
        }
        assert!(find_spec("nonexistent").is_none());
    }
}
