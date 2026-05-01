//! Persists `StoredToken` in the OS keychain.
//!
//! - Windows: Credential Manager (DPAPI under the hood)
//! - macOS:   Keychain
//! - Linux:   libsecret
//!
//! Uses the `keyring` crate. Only the access/refresh tokens, expiry, and
//! granted scopes are stored — never plaintext anywhere else (plan §7).

use keyring::Entry;
use tracing::warn;

use super::types::AuthError;
use super::StoredToken;

const SERVICE: &str = "voice-dictation";
const USER: &str = "github-oauth";

pub struct TokenStore;

impl TokenStore {
    pub fn save(token: &StoredToken) -> Result<(), AuthError> {
        let entry = Entry::new(SERVICE, USER).map_err(map_kr)?;
        let payload = serde_json::to_string(token)
            .map_err(|e| AuthError::Storage(format!("serialize: {e}")))?;
        entry.set_password(&payload).map_err(map_kr)?;
        Ok(())
    }

    pub fn load() -> Result<Option<StoredToken>, AuthError> {
        let entry = Entry::new(SERVICE, USER).map_err(map_kr)?;
        match entry.get_password() {
            Ok(s) => {
                let token: StoredToken = serde_json::from_str(&s)
                    .map_err(|e| AuthError::Storage(format!("deserialize: {e}")))?;
                Ok(Some(token))
            }
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => {
                warn!("keychain read failed: {e}");
                Err(AuthError::Storage(e.to_string()))
            }
        }
    }

    pub fn clear() -> Result<(), AuthError> {
        let entry = Entry::new(SERVICE, USER).map_err(map_kr)?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(AuthError::Storage(e.to_string())),
        }
    }
}

fn map_kr(e: keyring::Error) -> AuthError {
    AuthError::Storage(e.to_string())
}
