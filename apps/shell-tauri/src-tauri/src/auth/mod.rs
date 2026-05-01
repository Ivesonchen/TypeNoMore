//! GitHub OAuth Device Flow + SAML SSO + keychain-backed token store.
//!
//! See `voice-dictation-plan.md` §6.10 for the design.

mod device_flow;
mod sso;
mod store;
mod types;

pub use types::{AccessToken, AuthError, GitHubAccount, SsoStatus};

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tracing::{debug, info, warn};

use device_flow::{DeviceCodeResponse, DeviceFlow};
use store::TokenStore;

/// User-facing shell event names. Mirror these in
/// `packages/bridge/src/index.ts` (`TauriEvents`).
const EVT_DEVICE_FLOW_CHALLENGE: &str = "auth://device-flow";
const EVT_ACCOUNT_CHANGED: &str = "auth://account-changed";

/// GitHub OAuth client id. The desktop app is a public client (no secret).
/// Set `GITHUB_OAUTH_CLIENT_ID` at build time, or the dev placeholder is used
/// — the placeholder will fail the actual auth call so misconfiguration is
/// loud, not silent.
const CLIENT_ID: &str = match option_env!("GITHUB_OAUTH_CLIENT_ID") {
    Some(v) => v,
    None => "REPLACE_ME_WITH_REGISTERED_OAUTH_APP_CLIENT_ID",
};

const DEFAULT_SCOPES: &[&str] = &["read:user", "models:read"];

/// Shared service held in `app.manage(...)`.
pub struct AuthService {
    inner: Arc<AuthInner>,
}

struct AuthInner {
    app: AppHandle,
    http: reqwest::Client,
    state: Mutex<AuthState>,
}

#[derive(Default)]
struct AuthState {
    /// In-memory cache of the access token; persisted copy lives in the keychain.
    token: Option<StoredToken>,
    account: Option<GitHubAccount>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct StoredToken {
    access_token: String,
    refresh_token: Option<String>,
    /// Unix epoch seconds.
    expires_at: u64,
    scopes: Vec<String>,
}

impl AuthService {
    pub fn new(app: AppHandle) -> Self {
        let http = reqwest::Client::builder()
            .user_agent("VoiceDictation/0.0 (+desktop)")
            .build()
            .expect("reqwest client");

        let inner = Arc::new(AuthInner {
            app,
            http,
            state: Mutex::new(AuthState::default()),
        });

        // Best-effort hydrate from keychain so the user appears signed in
        // across launches.
        let inner_clone = inner.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = hydrate_from_keychain(&inner_clone).await {
                warn!("keychain hydrate skipped: {e}");
            }
        });

        Self { inner }
    }

    pub async fn sign_in_with_github(
        &self,
        scopes: Option<Vec<String>>,
    ) -> Result<GitHubAccount, AuthError> {
        if CLIENT_ID.starts_with("REPLACE_ME") {
            return Err(AuthError::Misconfigured(
                "GITHUB_OAUTH_CLIENT_ID is not set. Register an OAuth App with \
                 Device Flow enabled, then rebuild with the env var set."
                    .into(),
            ));
        }

        let scope_str = scopes
            .as_deref()
            .map(|s| s.iter().map(String::as_str).collect::<Vec<_>>())
            .unwrap_or_else(|| DEFAULT_SCOPES.to_vec())
            .join(" ");

        let flow = DeviceFlow::new(self.inner.http.clone(), CLIENT_ID, &scope_str);
        let challenge: DeviceCodeResponse = flow.request_code().await?;

        // Surface the challenge to the web app and open the verification URL.
        let payload = serde_json::json!({
            "userCode": challenge.user_code,
            "verificationUri": challenge.verification_uri,
            "expiresAt": now_secs().saturating_add(challenge.expires_in) * 1000,
            "intervalSeconds": challenge.interval,
        });
        let _ = self.inner.app.emit(EVT_DEVICE_FLOW_CHALLENGE, payload);
        info!(
            user_code = %challenge.user_code,
            verification_uri = %challenge.verification_uri,
            "device flow challenge issued"
        );

        // Open default browser. Failure here is non-fatal — the UI shows
        // the URL too.
        if let Err(e) = open_url_in_browser(&self.inner.app, &challenge.verification_uri) {
            warn!("failed to open verification URL in browser: {e}");
        }

        // Poll until the user completes auth.
        let token_resp = flow.poll_for_token(&challenge).await?;
        let stored = StoredToken {
            access_token: token_resp.access_token.clone(),
            refresh_token: token_resp.refresh_token.clone(),
            expires_at: now_secs().saturating_add(token_resp.expires_in.unwrap_or(8 * 3600)),
            scopes: token_resp
                .scope
                .as_deref()
                .unwrap_or("")
                .split([',', ' '])
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect(),
        };

        // Persist tokens BEFORE making any authed call — if the keychain is
        // unavailable, we still fail closed with a clear error.
        TokenStore::save(&stored)?;

        // Fetch /user to populate the account card.
        let account = fetch_account(&self.inner.http, &stored).await?;

        {
            let mut s = self.inner.state.lock().await;
            s.token = Some(stored);
            s.account = Some(account.clone());
        }

        let _ = self
            .inner
            .app
            .emit(EVT_ACCOUNT_CHANGED, Some(account.clone()));

        Ok(account)
    }

    pub async fn sign_out(&self) -> Result<(), AuthError> {
        let _ = TokenStore::clear();
        {
            let mut s = self.inner.state.lock().await;
            s.token = None;
            s.account = None;
        }
        let _ = self
            .inner
            .app
            .emit::<Option<GitHubAccount>>(EVT_ACCOUNT_CHANGED, None);
        Ok(())
    }

    pub async fn get_account(&self) -> Result<Option<GitHubAccount>, AuthError> {
        Ok(self.inner.state.lock().await.account.clone())
    }

    pub async fn get_access_token(&self, audience: &str) -> Result<AccessToken, AuthError> {
        // For now we treat every audience the same — GitHub issues one token
        // that's valid for both the REST API and inference endpoints once the
        // `models:read` scope is granted. Per-audience exchange can layer on
        // later (plan §6.4).
        debug!(audience, "get_access_token");
        let s = self.inner.state.lock().await;
        let token = s
            .token
            .as_ref()
            .ok_or(AuthError::NotSignedIn)?;
        Ok(AccessToken {
            token: token.access_token.clone(),
            expires_at: token.expires_at.saturating_mul(1000),
            audience: audience.to_owned(),
        })
    }

    pub async fn check_sso_authorization(&self, org: &str) -> Result<SsoStatus, AuthError> {
        let token = {
            let s = self.inner.state.lock().await;
            s.token.as_ref().map(|t| t.access_token.clone())
        };
        let Some(token) = token else {
            return Err(AuthError::NotSignedIn);
        };

        let status = sso::probe_sso_authorization(&self.inner.http, &token, org).await?;

        if status.authorized {
            // Track org in the cached account so the UI renders the green tick.
            let mut s = self.inner.state.lock().await;
            if let Some(acct) = s.account.as_mut() {
                if !acct.sso_orgs.iter().any(|o| o == org) {
                    acct.sso_orgs.push(org.to_owned());
                    let _ = self
                        .inner
                        .app
                        .emit(EVT_ACCOUNT_CHANGED, Some(acct.clone()));
                }
            }
        }

        Ok(status)
    }
}

async fn hydrate_from_keychain(inner: &Arc<AuthInner>) -> Result<(), AuthError> {
    let Some(stored) = TokenStore::load()? else {
        return Ok(());
    };
    let account = fetch_account(&inner.http, &stored).await.ok();
    let mut s = inner.state.lock().await;
    s.token = Some(stored);
    if let Some(acct) = account.clone() {
        s.account = Some(acct.clone());
        let _ = inner.app.emit(EVT_ACCOUNT_CHANGED, Some(acct));
    }
    Ok(())
}

async fn fetch_account(
    http: &reqwest::Client,
    token: &StoredToken,
) -> Result<GitHubAccount, AuthError> {
    #[derive(Deserialize)]
    struct UserResp {
        login: String,
        id: u64,
        name: Option<String>,
        avatar_url: Option<String>,
    }

    let resp = http
        .get("https://api.github.com/user")
        .bearer_auth(&token.access_token)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(AuthError::Network)?;

    if !resp.status().is_success() {
        return Err(AuthError::GitHub(format!(
            "GET /user returned {}",
            resp.status()
        )));
    }

    let user: UserResp = resp.json().await.map_err(AuthError::Network)?;

    Ok(GitHubAccount {
        login: user.login,
        id: user.id,
        name: user.name,
        avatar_url: user.avatar_url,
        scopes: token.scopes.clone(),
        sso_orgs: vec![],
    })
}

fn open_url_in_browser(app: &AppHandle, url: &str) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
