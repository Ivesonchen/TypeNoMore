//! Implements GitHub's OAuth Device Authorization Grant flow (RFC 8628).
//!
//! Endpoints:
//!   POST https://github.com/login/device/code
//!   POST https://github.com/login/oauth/access_token

use std::time::Duration;

use serde::Deserialize;
use tokio::time::sleep;
use tracing::debug;

use super::types::AuthError;

const DEVICE_CODE_URL: &str = "https://github.com/login/device/code";
const ACCESS_TOKEN_URL: &str = "https://github.com/login/oauth/access_token";

#[derive(Clone, Debug, Deserialize)]
pub struct DeviceCodeResponse {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: String,
    /// Seconds until `device_code` expires.
    pub expires_in: u64,
    /// Polling interval in seconds.
    pub interval: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AccessTokenResponse {
    pub access_token: String,
    pub token_type: Option<String>,
    pub scope: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_in: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct AccessTokenError {
    error: String,
    #[serde(default)]
    error_description: Option<String>,
}

pub struct DeviceFlow {
    http: reqwest::Client,
    client_id: String,
    scope: String,
}

impl DeviceFlow {
    pub fn new(http: reqwest::Client, client_id: &str, scope: &str) -> Self {
        Self {
            http,
            client_id: client_id.to_owned(),
            scope: scope.to_owned(),
        }
    }

    pub async fn request_code(&self) -> Result<DeviceCodeResponse, AuthError> {
        let resp = self
            .http
            .post(DEVICE_CODE_URL)
            .header("Accept", "application/json")
            .form(&[
                ("client_id", self.client_id.as_str()),
                ("scope", self.scope.as_str()),
            ])
            .send()
            .await?;

        if !resp.status().is_success() {
            return Err(AuthError::GitHub(format!(
                "device/code returned {}",
                resp.status()
            )));
        }
        let body: DeviceCodeResponse = resp.json().await?;
        debug!(user_code = %body.user_code, "device code issued");
        Ok(body)
    }

    /// Polls for the access token, honoring `interval` and `slow_down` per
    /// RFC 8628 §3.5. Stops when the device code expires or the user denies.
    pub async fn poll_for_token(
        &self,
        challenge: &DeviceCodeResponse,
    ) -> Result<AccessTokenResponse, AuthError> {
        let mut interval = challenge.interval.max(1);
        let deadline =
            std::time::Instant::now() + Duration::from_secs(challenge.expires_in.max(60));

        loop {
            if std::time::Instant::now() >= deadline {
                return Err(AuthError::DeviceFlowExpired);
            }
            sleep(Duration::from_secs(interval)).await;

            let resp = self
                .http
                .post(ACCESS_TOKEN_URL)
                .header("Accept", "application/json")
                .form(&[
                    ("client_id", self.client_id.as_str()),
                    ("device_code", challenge.device_code.as_str()),
                    (
                        "grant_type",
                        "urn:ietf:params:oauth:grant-type:device_code",
                    ),
                ])
                .send()
                .await?;

            // GitHub returns 200 even for "still pending" — the body discriminates.
            let text = resp.text().await?;
            if let Ok(token) = serde_json::from_str::<AccessTokenResponse>(&text) {
                return Ok(token);
            }
            let err: AccessTokenError = serde_json::from_str(&text)
                .map_err(|_| AuthError::GitHub(format!("unexpected token response: {text}")))?;
            match err.error.as_str() {
                "authorization_pending" => continue,
                "slow_down" => {
                    interval = interval.saturating_add(5);
                    continue;
                }
                "expired_token" => return Err(AuthError::DeviceFlowExpired),
                "access_denied" => return Err(AuthError::DeviceFlowDenied),
                other => {
                    return Err(AuthError::GitHub(format!(
                        "{other}: {}",
                        err.error_description.unwrap_or_default()
                    )))
                }
            }
        }
    }
}
