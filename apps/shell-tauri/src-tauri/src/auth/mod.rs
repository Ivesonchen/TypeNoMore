//! GitHub sign-in via the bundled `copilot` CLI subprocess. Mirrors the
//! Cat Claw approach: the CLI owns the OAuth Device Flow, persists the
//! token to `~/.copilot/config.json` + the OS credential store, and is
//! later spawned again to actually call Copilot. We don't see the GitHub
//! token at all; the renderer only learns *which* GitHub user is signed in.
//!
//! See `voice-dictation-plan.md` §6.10 and Cat Claw's
//! `electron/backend/copilot/provider.ts` for the design.

mod cli_login;
mod copilot_config;
mod types;

pub use types::{AccessToken, AuthError, GitHubAccount, SsoStatus};

use std::sync::Arc;

use serde::Deserialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::Mutex;
use tracing::{info, warn};

use crate::cli_path;
use cli_login::{DeviceCode, LoginSession};

/// User-facing shell event names. Mirror these in
/// `packages/bridge/src/index.ts` (`TauriEvents`).
const EVT_DEVICE_FLOW_CHALLENGE: &str = "auth://device-flow";
const EVT_ACCOUNT_CHANGED: &str = "auth://account-changed";

/// Estimated lifetime of a GitHub device code (8 min, GitHub's documented
/// default). The CLI doesn't surface the real value to us, so this is
/// what the UI shows in the "expires in" hint.
const DEVICE_CODE_LIFETIME_SECS: u64 = 8 * 60;
/// Suggested polling interval the UI shows next to the device code.
const DEVICE_CODE_INTERVAL_SECS: u64 = 5;

/// Shared service held in `app.manage(...)`.
pub struct AuthService {
    inner: Arc<AuthInner>,
}

struct AuthInner {
    app: AppHandle,
    http: reqwest::Client,
    state: Mutex<AuthState>,
    login: Arc<LoginSession>,
}

#[derive(Default)]
struct AuthState {
    account: Option<GitHubAccount>,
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
            login: LoginSession::new(),
        });

        // Best-effort hydrate from `~/.copilot/config.json` so the user
        // appears signed in across app launches.
        let inner_clone = inner.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(e) = hydrate_from_cli_config(&inner_clone).await {
                warn!("copilot config hydrate skipped: {e}");
            }
        });

        Self { inner }
    }

    pub async fn sign_in_with_github(
        &self,
        _scopes: Option<Vec<String>>,
    ) -> Result<GitHubAccount, AuthError> {
        // Scopes are fixed by the bundled Copilot CLI; the parameter is
        // ignored but kept for bridge-contract symmetry.
        let cli_path = cli_path::get_bundled_cli_path()
            .map_err(|e| AuthError::CliNotFound(e.to_string()))?;
        info!(cli = %cli_path.display(), "starting copilot login");

        let app = self.inner.app.clone();
        self.inner
            .login
            .run(&cli_path, move |code: DeviceCode| {
                let payload = serde_json::json!({
                    "userCode": code.user_code,
                    "verificationUri": code.verification_uri,
                    // We don't know the real expiry from the CLI — surface a
                    // conservative estimate so the UI can render "expires in".
                    "expiresAt": (now_secs().saturating_add(DEVICE_CODE_LIFETIME_SECS)) * 1000,
                    "intervalSeconds": DEVICE_CODE_INTERVAL_SECS,
                });
                let _ = app.emit(EVT_DEVICE_FLOW_CHALLENGE, payload);
            })
            .await?;

        // CLI exited cleanly → the user is signed in. Read the config to
        // discover which login they used, then enrich with avatar via the
        // unauthenticated /users/{login} endpoint.
        let login = copilot_config::current_user_login()?
            .ok_or_else(|| AuthError::DeviceFlowFailed(
                "copilot login finished but no user recorded in config.json".into(),
            ))?;
        let account = fetch_public_account(&self.inner.http, &login).await?;

        {
            let mut s = self.inner.state.lock().await;
            s.account = Some(account.clone());
        }
        let _ = self
            .inner
            .app
            .emit(EVT_ACCOUNT_CHANGED, Some(account.clone()));
        info!(user = %account.login, "github sign-in complete");
        Ok(account)
    }

    pub async fn sign_out(&self) -> Result<(), AuthError> {
        // Cancel any in-flight login so a prompt re-sign-in works.
        self.inner.login.cancel().await;

        // Clear the CLI's cached auth from ~/.copilot/config.json. Best
        // effort — if it fails the user can still re-sign-in via
        // `copilot logout` manually.
        if let Err(e) = copilot_config::clear_logged_in_user() {
            warn!("failed to clear copilot config: {e}");
        }

        // Best-effort: also remove the OS credential entry the CLI uses.
        // Cat Claw does the same; we don't fail sign-out if it's missing.
        if let Err(e) = clear_cli_credential() {
            warn!("failed to clear copilot-cli credential: {e}");
        }

        {
            let mut s = self.inner.state.lock().await;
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

    pub async fn get_access_token(&self, _audience: &str) -> Result<AccessToken, AuthError> {
        // The Copilot CLI keeps its own token; we never see it. Features
        // that need to call models go through the CLI rather than direct
        // REST. Mirrors Cat Claw's design — see plan §6.10.
        Err(AuthError::Unsupported(
            "Access tokens are owned by the bundled Copilot CLI; invoke it \
             via the upcoming bridge.copilot surface instead."
                .into(),
        ))
    }

    pub async fn check_sso_authorization(&self, _org: &str) -> Result<SsoStatus, AuthError> {
        // SSO is enforced by the CLI on the request path; without a raw
        // token we can't probe `GET /orgs`. Surface as a benign no-op so
        // the UI doesn't render an SSO panel that can't work.
        Ok(SsoStatus {
            authorized: true,
            sso_url: None,
        })
    }
}

async fn hydrate_from_cli_config(inner: &Arc<AuthInner>) -> Result<(), AuthError> {
    let Some(login) = copilot_config::current_user_login()? else {
        return Ok(());
    };
    let account = fetch_public_account(&inner.http, &login).await.ok();
    if let Some(acct) = account {
        let mut s = inner.state.lock().await;
        s.account = Some(acct.clone());
        let _ = inner.app.emit(EVT_ACCOUNT_CHANGED, Some(acct));
    }
    Ok(())
}

/// Looks up basic profile info using the unauthenticated `GET /users/{login}`
/// endpoint. Rate limit is 60/hr per IP — fine for cold-start hydrate.
async fn fetch_public_account(
    http: &reqwest::Client,
    login: &str,
) -> Result<GitHubAccount, AuthError> {
    #[derive(Deserialize)]
    struct UserResp {
        login: String,
        id: u64,
        name: Option<String>,
        avatar_url: Option<String>,
    }

    let url = format!("https://api.github.com/users/{login}");
    let resp = http
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(AuthError::Network)?;

    if !resp.status().is_success() {
        // Non-fatal: still surface the login even if profile lookup fails.
        warn!(
            status = %resp.status(),
            "GET /users/{} failed; returning minimal account",
            login
        );
        return Ok(GitHubAccount {
            login: login.to_owned(),
            id: 0,
            name: None,
            avatar_url: None,
            scopes: vec![],
            sso_orgs: vec![],
        });
    }

    let user: UserResp = resp.json().await.map_err(AuthError::Network)?;
    Ok(GitHubAccount {
        login: user.login,
        id: user.id,
        name: user.name,
        avatar_url: user.avatar_url,
        scopes: vec![],
        sso_orgs: vec![],
    })
}

/// Removes the OAuth credential the Copilot CLI persists in the OS keychain
/// under service name `copilot-cli`. Best-effort.
fn clear_cli_credential() -> Result<(), AuthError> {
    use keyring::Entry;
    // The CLI uses the active user as the account name; try the most likely
    // identifiers in order.
    for user in ["github", "default", whoami_or("user").as_str()] {
        if let Ok(entry) = Entry::new("copilot-cli", user) {
            match entry.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => warn!("delete keyring entry copilot-cli/{user}: {e}"),
            }
        }
    }
    Ok(())
}

fn whoami_or(default: &str) -> String {
    std::env::var("USERNAME") // Windows
        .or_else(|_| std::env::var("USER")) // Unix
        .unwrap_or_else(|_| default.to_owned())
}

fn now_secs() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
