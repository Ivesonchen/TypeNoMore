//! Reads and mutates `~/.copilot/config.json`, the file the Copilot CLI uses
//! to persist the signed-in account list.
//!
//! The CLI writes JSON-with-comments (`//` line + `/* */` block); plain
//! `serde_json` rejects it. This module mirrors `parse-copilot-config.ts`
//! from Cat Claw (with its tests), except the Rust version targets
//! `serde_json::Value` instead of an opaque object.

use std::fs;
use std::path::PathBuf;

use serde_json::Value;
use tracing::warn;

use super::types::AuthError;

/// Returns `~/.copilot/config.json` (or platform equivalent).
pub fn config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".copilot").join("config.json"))
}

/// Reads the config file and returns it parsed as JSON. `Ok(None)` if the
/// file doesn't exist (i.e. the user has never run `copilot login`).
pub fn read() -> Result<Option<Value>, AuthError> {
    let Some(path) = config_path() else {
        return Ok(None);
    };
    if !path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| AuthError::Internal(format!("read {}: {e}", path.display())))?;
    Ok(Some(parse_json_with_comments(&raw)?))
}

/// Strips JS-style comments and parses as JSON. Preserves comment-like
/// substrings inside string literals (so a URL like `https://x/y` survives).
pub fn parse_json_with_comments(input: &str) -> Result<Value, AuthError> {
    let stripped = strip_comments(input);
    serde_json::from_str(&stripped)
        .map_err(|e| AuthError::Internal(format!("parse copilot config: {e}")))
}

fn strip_comments(input: &str) -> String {
    let bytes = input.as_bytes();
    let n = bytes.len();
    let mut out = String::with_capacity(n);
    let mut i = 0;
    while i < n {
        let c = bytes[i];
        // String literal — copy verbatim, honoring `\` escapes.
        if c == b'"' {
            out.push('"');
            i += 1;
            while i < n {
                let ch = bytes[i];
                out.push(ch as char);
                if ch == b'\\' && i + 1 < n {
                    out.push(bytes[i + 1] as char);
                    i += 2;
                    continue;
                }
                i += 1;
                if ch == b'"' {
                    break;
                }
            }
            continue;
        }
        // Line comment — drop through (but not including) the newline.
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'/' {
            while i < n && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        // Block comment — drop through the closing `*/`.
        if c == b'/' && i + 1 < n && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < n && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(n);
            continue;
        }
        out.push(c as char);
        i += 1;
    }
    out
}

/// Returns the signed-in user login from the Copilot CLI config, or
/// `None` if the user has never signed in. Handles both the current CLI
/// schema (camelCase `lastLoggedInUser: { host, login }`) and the legacy
/// snake_case `last_logged_in_user: "<login>"` string form as a fallback.
pub fn current_user_login() -> Result<Option<String>, AuthError> {
    let Some(cfg) = read()? else { return Ok(None) };
    // Current CLI: `lastLoggedInUser` is an object with a `login` field.
    if let Some(login) = cfg
        .get("lastLoggedInUser")
        .and_then(|v| v.get("login"))
        .and_then(|v| v.as_str())
    {
        return Ok(Some(login.to_owned()));
    }
    // Fallback for older CLI builds (and Cat Claw's reference impl).
    Ok(cfg
        .get("last_logged_in_user")
        .and_then(|v| v.as_str())
        .map(str::to_owned))
}

/// Removes the signed-in user keys from the Copilot CLI config so a
/// subsequent launch doesn't auto-resume the previous session. Strips
/// both the current camelCase keys (`lastLoggedInUser`, `loggedInUsers`)
/// and the legacy snake_case ones for older CLI builds. Best-effort — if
/// the file is missing we just return Ok.
pub fn clear_logged_in_user() -> Result<(), AuthError> {
    let Some(path) = config_path() else {
        return Ok(());
    };
    if !path.exists() {
        return Ok(());
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| AuthError::Internal(format!("read {}: {e}", path.display())))?;
    let mut cfg = parse_json_with_comments(&raw)?;
    let obj = cfg.as_object_mut().ok_or_else(|| {
        AuthError::Internal("copilot config root is not a JSON object".into())
    })?;
    // Current CLI schema.
    obj.remove("lastLoggedInUser");
    obj.remove("loggedInUsers");
    // Legacy schema (and Cat Claw's reference impl).
    obj.remove("last_logged_in_user");
    obj.remove("logged_in_users");
    let serialized = serde_json::to_string_pretty(&cfg)
        .map_err(|e| AuthError::Internal(format!("serialize copilot config: {e}")))?;
    if let Err(e) = fs::write(&path, serialized) {
        warn!("failed to rewrite {}: {e}", path.display());
        return Err(AuthError::Internal(format!("write {}: {e}", path.display())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_line_comments() {
        let input = "// header\n{\"last_logged_in_user\":\"alice\"}";
        let v = parse_json_with_comments(input).unwrap();
        assert_eq!(v["last_logged_in_user"], "alice");
    }

    #[test]
    fn strips_inline_block_comments() {
        let input = "{\"last_logged_in_user\":\"alice\" /* primary */}";
        let v = parse_json_with_comments(input).unwrap();
        assert_eq!(v["last_logged_in_user"], "alice");
    }

    #[test]
    fn preserves_comment_like_substring_in_string() {
        let input = "{\"url\":\"https://example.com/x\"}";
        let v = parse_json_with_comments(input).unwrap();
        assert_eq!(v["url"], "https://example.com/x");
    }

    /// Real-world shape the current Copilot CLI writes (May 2026).
    #[test]
    fn reads_current_camel_case_schema() {
        let raw = r#"// User settings belong in settings.json.
// This file is managed automatically.
{
  "firstLaunchAt": "2026-05-08T18:43:42.320Z",
  "lastLoggedInUser": {
    "host": "https://github.com",
    "login": "xiaoqianchen_microsoft"
  },
  "loggedInUsers": [
    { "host": "https://github.com", "login": "xiaoqianchen_microsoft" }
  ]
}"#;
        let v = parse_json_with_comments(raw).unwrap();
        assert_eq!(v["lastLoggedInUser"]["login"], "xiaoqianchen_microsoft");
    }
}
