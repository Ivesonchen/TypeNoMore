//! SAML SSO authorization probe.
//!
//! GitHub returns 403 with an `X-GitHub-SSO` header when a token isn't
//! authorized for an SSO-protected org. Header format:
//!   `X-GitHub-SSO: required; url=https://github.com/orgs/<org>/sso?...`
//!
//! See plan §6.10.

use tracing::debug;

use super::types::{AuthError, SsoStatus};

/// Probes whether `token` is SSO-authorized for `org` by hitting an
/// org-protected endpoint. We use `GET /orgs/{org}` because every authenticated
/// member can read it, but it still triggers SSO enforcement.
pub async fn probe_sso_authorization(
    http: &reqwest::Client,
    token: &str,
    org: &str,
) -> Result<SsoStatus, AuthError> {
    let url = format!("https://api.github.com/orgs/{org}");
    let resp = http
        .get(&url)
        .bearer_auth(token)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await?;

    let status = resp.status();
    let sso_header = resp
        .headers()
        .get("X-GitHub-SSO")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    debug!(%status, ?sso_header, "sso probe");

    if status.is_success() {
        return Ok(SsoStatus {
            authorized: true,
            sso_url: None,
        });
    }

    if status.as_u16() == 403 {
        if let Some(header) = sso_header.as_deref() {
            if let Some(url) = parse_sso_url(header) {
                return Ok(SsoStatus {
                    authorized: false,
                    sso_url: Some(url),
                });
            }
        }
        // 403 without the header means it's a permissions issue, not SSO.
        return Err(AuthError::GitHub(format!(
            "GET /orgs/{org} forbidden (no SSO header). The account may not be a member."
        )));
    }

    if status.as_u16() == 404 {
        // Treat unknown org / no-membership as "not applicable, but signed in".
        return Ok(SsoStatus {
            authorized: true,
            sso_url: None,
        });
    }

    Err(AuthError::GitHub(format!(
        "SSO probe for {org} returned {status}"
    )))
}

/// Extracts the `url=...` value from an `X-GitHub-SSO` header.
fn parse_sso_url(header: &str) -> Option<String> {
    for part in header.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("url=") {
            // Some servers wrap it in quotes; strip if so.
            let cleaned = rest.trim_matches('"').trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_owned());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::parse_sso_url;

    #[test]
    fn parses_canonical_header() {
        let h = "required; url=https://github.com/orgs/microsoft/sso?authorization_request=ABC";
        assert_eq!(
            parse_sso_url(h).as_deref(),
            Some("https://github.com/orgs/microsoft/sso?authorization_request=ABC")
        );
    }

    #[test]
    fn parses_quoted_url() {
        let h = "required; url=\"https://github.com/orgs/microsoft/sso?x=1\"";
        assert_eq!(
            parse_sso_url(h).as_deref(),
            Some("https://github.com/orgs/microsoft/sso?x=1")
        );
    }

    #[test]
    fn returns_none_when_url_missing() {
        assert!(parse_sso_url("required").is_none());
    }
}
