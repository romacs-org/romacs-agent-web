use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use serde_json::Value;
use tokio::process::Command;
use tokio::sync::Mutex;

const TAILSCALE_TIMEOUT: Duration = Duration::from_secs(5);

type OwnerLookupFn =
    Arc<dyn Fn() -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync>;

/// Extract the device owner's `LoginName` from `tailscale status --json`.
pub fn parse_tailnet_owner(raw: &[u8]) -> Option<String> {
    let status: Value = serde_json::from_slice(raw).ok()?;
    let user_id = status.get("Self")?.get("UserID")?;
    let id_key = match user_id {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    let login = status
        .get("User")?
        .get(&id_key)?
        .get("LoginName")?
        .as_str()?;
    (!login.is_empty()).then(|| login.to_owned())
}

/// Parse `{"allow": ["LOGIN", ...]}` from `relay.json`.
pub fn parse_allowlist(text: &str) -> Result<Vec<String>, String> {
    let config: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let logins = config
        .get("allow")
        .and_then(Value::as_array)
        .ok_or_else(|| "no \"allow\" list".to_owned())?;
    Ok(logins
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect())
}

/// Validate a WebSocket caller's tailnet login against the allowlist and Origin.
pub fn check_ws_access<'a>(
    login: Option<&'a str>,
    origin: Option<&str>,
    authority: &str,
    allowed: &[String],
) -> Result<&'a str, &'static str> {
    let Some(login) = login.filter(|s| !s.is_empty()) else {
        return Err("no tailnet login");
    };
    if !allowed.iter().any(|entry| entry == login) {
        return Err("this login may not");
    }
    if let Some(origin) = origin
        && origin != format!("https://{authority}")
    {
        return Err("another site's page");
    }
    Ok(login)
}

pub fn read_allowlist(path: &Path) -> Result<Vec<String>, String> {
    match std::fs::read_to_string(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(format!("{}: {err}", path.display())),
        Ok(text) => parse_allowlist(&text).map_err(|e| format!("{}: {e}", path.display())),
    }
}

async fn lookup_tailscale_owner() -> Option<String> {
    let fut = Command::new("tailscale")
        .args(["status", "--json"])
        .output();
    let output = tokio::time::timeout(TAILSCALE_TIMEOUT, fut)
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_tailnet_owner(&output.stdout)
}

pub struct OwnerResolver {
    cached: OnceLock<String>,
    inflight: Mutex<()>,
    lookup: OwnerLookupFn,
}

impl OwnerResolver {
    pub fn from_tailscale() -> Self {
        Self::with_lookup(|| Box::pin(lookup_tailscale_owner()))
    }

    pub fn fixed(owner: impl Into<String>) -> Self {
        let resolver = Self::from_tailscale();
        let _ = resolver.cached.set(owner.into());
        resolver
    }

    pub fn with_lookup<F>(lookup: F) -> Self
    where
        F: Fn() -> Pin<Box<dyn Future<Output = Option<String>> + Send>> + Send + Sync + 'static,
    {
        Self {
            cached: OnceLock::new(),
            inflight: Mutex::new(()),
            lookup: Arc::new(lookup),
        }
    }

    pub async fn resolve(&self) -> Option<&str> {
        if let Some(owner) = self.cached.get() {
            return Some(owner.as_str());
        }
        let _guard = self.inflight.lock().await;
        if let Some(owner) = self.cached.get() {
            return Some(owner.as_str());
        }
        let found = (self.lookup)().await?;
        let _ = self.cached.set(found);
        self.cached.get().map(String::as_str)
    }

    pub async fn is_owner(&self, login: Option<&str>) -> bool {
        let Some(owner) = self.resolve().await else {
            return false;
        };
        login == Some(owner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_and_incomplete_tailscale_status() {
        assert_eq!(parse_tailnet_owner(b"null"), None);
        assert_eq!(parse_tailnet_owner(b"{}"), None);
        assert_eq!(
            parse_tailnet_owner(br#"{"Self":{"UserID":42},"User":null}"#),
            None
        );
        assert_eq!(
            parse_tailnet_owner(br#"{"Self":{"UserID":42},"User":{}}"#),
            None
        );
        assert_eq!(
            parse_tailnet_owner(br#"{"Self":{"UserID":42},"User":{"42":{"LoginName":""}}}"#),
            None
        );
        assert_eq!(
            parse_tailnet_owner(
                br#"{"Self":{"UserID":42},"User":{"42":{"LoginName":"owner@example"}}}"#
            ),
            Some("owner@example".to_owned())
        );
    }

    #[test]
    fn validates_ws_login_allowlist_and_origin() {
        let allowed = vec!["me@example".to_owned()];
        assert_eq!(
            check_ws_access(None, None, "box.ts.net", &allowed),
            Err("no tailnet login")
        );
        assert_eq!(
            check_ws_access(Some("other@example"), None, "box.ts.net", &allowed),
            Err("this login may not")
        );
        assert_eq!(
            check_ws_access(
                Some("me@example"),
                Some("https://evil.example"),
                "box.ts.net",
                &allowed
            ),
            Err("another site's page")
        );
        assert_eq!(
            check_ws_access(
                Some("me@example"),
                Some("https://box.ts.net"),
                "box.ts.net",
                &allowed
            ),
            Ok("me@example")
        );
        assert_eq!(
            check_ws_access(Some("me@example"), None, "box.ts.net", &allowed),
            Ok("me@example")
        );
    }
}
