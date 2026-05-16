use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Account info returned to the web app. Field names use camelCase via serde
/// rename so the renderer code matches `GitHubAccount` in
/// `packages/bridge/src/index.ts`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHubAccount {
    pub login: String,
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub scopes: Vec<String>,
    pub sso_orgs: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessToken {
    pub token: String,
    /// Unix epoch milliseconds.
    pub expires_at: u64,
    pub audience: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SsoStatus {
    pub authorized: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sso_url: Option<String>,
}

#[derive(Debug, Error)]
// Several variants are kept as part of the public error surface even though
// the current CLI-backed code path doesn't construct them yet — direct REST
// fallbacks (NotSignedIn, GitHub, etc.) are expected to land back when the
// upcoming `bridge.copilot` surface needs them.
#[allow(dead_code)]
pub enum AuthError {
    #[error("Not signed in.")]
    NotSignedIn,

    #[error("Auth misconfigured: {0}")]
    Misconfigured(String),

    #[error("Network error: {0}")]
    Network(#[from] reqwest::Error),

    #[error("GitHub returned an error: {0}")]
    GitHub(String),

    #[error("Device flow expired before the user completed sign-in.")]
    DeviceFlowExpired,

    #[error("User denied the device flow request.")]
    DeviceFlowDenied,

    #[error("Device flow timed out: {0}")]
    DeviceFlowTimeout(String),

    #[error("Device flow failed: {0}")]
    DeviceFlowFailed(String),

    #[error("Copilot CLI not found: {0}")]
    CliNotFound(String),

    #[error("Failed to launch Copilot CLI: {0}")]
    CliSpawn(String),

    #[error("Not supported in CLI-backed mode: {0}")]
    Unsupported(String),

    #[error("Token store error: {0}")]
    Storage(String),

    #[error("Internal error: {0}")]
    Internal(String),
}

// Tauri requires command error types to be `Serialize` so the renderer gets a
// proper error object instead of a `tauri::Error::FailedToSerializeErr`.
impl serde::Serialize for AuthError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("AuthError", 2)?;
        let kind = match self {
            AuthError::NotSignedIn => "NotSignedIn",
            AuthError::Misconfigured(_) => "Misconfigured",
            AuthError::Network(_) => "Network",
            AuthError::GitHub(_) => "GitHub",
            AuthError::DeviceFlowExpired => "DeviceFlowExpired",
            AuthError::DeviceFlowDenied => "DeviceFlowDenied",
            AuthError::DeviceFlowTimeout(_) => "DeviceFlowTimeout",
            AuthError::DeviceFlowFailed(_) => "DeviceFlowFailed",
            AuthError::CliNotFound(_) => "CliNotFound",
            AuthError::CliSpawn(_) => "CliSpawn",
            AuthError::Unsupported(_) => "Unsupported",
            AuthError::Storage(_) => "Storage",
            AuthError::Internal(_) => "Internal",
        };
        s.serialize_field("kind", kind)?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}
