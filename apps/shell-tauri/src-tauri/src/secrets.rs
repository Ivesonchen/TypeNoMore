//! Generic keychain-backed secret store for non-OAuth secrets (e.g. STT API keys).
//!
//! Distinct from `auth/store.rs` which is OAuth-specific. Each key gets its own
//! keychain entry under service `voice-dictation`, account `secret:<key>`, so
//! secrets can be enumerated/revoked independently of the OAuth tokens.

use keyring::Entry;
use serde::Serialize;
use thiserror::Error;
use tracing::{info, warn};

const SERVICE: &str = "voice-dictation";

#[derive(Debug, Error)]
pub enum SecretsError {
    #[error("Secrets store error: {0}")]
    Storage(String),
}

impl Serialize for SecretsError {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("SecretsError", 2)?;
        s.serialize_field("kind", "Storage")?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

fn entry_for(key: &str) -> Result<Entry, SecretsError> {
    Entry::new(SERVICE, &format!("secret:{key}"))
        .map_err(|e| SecretsError::Storage(e.to_string()))
}

pub fn set(key: &str, value: &str) -> Result<(), SecretsError> {
    let entry = entry_for(key)?;
    match entry.set_password(value) {
        Ok(()) => {
            info!(
                "secrets::set ok: service={SERVICE} account=secret:{key} value_len={}",
                value.len()
            );
            Ok(())
        }
        Err(e) => {
            warn!("secrets::set FAILED: service={SERVICE} account=secret:{key} err={e}");
            Err(SecretsError::Storage(e.to_string()))
        }
    }
}

pub fn get(key: &str) -> Result<Option<String>, SecretsError> {
    let entry = entry_for(key)?;
    match entry.get_password() {
        Ok(v) => {
            info!(
                "secrets::get ok: service={SERVICE} account=secret:{key} value_len={}",
                v.len()
            );
            Ok(Some(v))
        }
        Err(keyring::Error::NoEntry) => {
            info!("secrets::get NoEntry: service={SERVICE} account=secret:{key}");
            Ok(None)
        }
        Err(e) => {
            warn!("secrets::get FAILED: service={SERVICE} account=secret:{key} err={e}");
            Err(SecretsError::Storage(e.to_string()))
        }
    }
}

pub fn delete(key: &str) -> Result<(), SecretsError> {
    match entry_for(key)?.delete_credential() {
        Ok(()) => Ok(()),
        Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(SecretsError::Storage(e.to_string())),
    }
}
