use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use bytes::Bytes;
use flate2::Compression;
use flate2::write::GzEncoder;
use sha2::{Digest, Sha256};

pub fn mime_for_ext(ext: &str) -> Option<&'static str> {
    match ext {
        "html" => Some("text/html; charset=utf-8"),
        "js" => Some("text/javascript; charset=utf-8"),
        "css" => Some("text/css; charset=utf-8"),
        "webmanifest" => Some("application/manifest+json; charset=utf-8"),
        "svg" => Some("image/svg+xml"),
        "png" => Some("image/png"),
        "woff2" => Some("font/woff2"),
        _ => None,
    }
}

pub fn is_compressible(ext: &str) -> bool {
    mime_for_ext(ext).is_some() && !matches!(ext, "png" | "woff2")
}

/// Split `/v/<hex>/path` into `(Some(release), path)`, ignoring query strings.
pub fn parse_static_path(request_path: &str) -> (Option<&str>, &str) {
    let path = request_path.split('?').next().unwrap_or("/");
    if let Some(rest) = path.strip_prefix("/v/")
        && let Some((tag, tail)) = rest.split_once('/')
        && !tag.is_empty()
        && tag.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        let rel = tail.trim_start_matches('/');
        return (Some(tag), if rel.is_empty() { "index.html" } else { rel });
    }
    let rel = path.trim_start_matches('/');
    (None, if rel.is_empty() { "index.html" } else { rel })
}

pub fn is_safe_asset_name(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && name != "."
        && name != ".."
}

/// Compute a 12-hex-char release identifier from sorted `(name, mtime_ns, size)`.
pub fn compute_release_hash(entries: &[(String, i128, u64)]) -> String {
    let mut hasher = Sha256::new();
    for (name, mtime_ns, size) in entries {
        hasher.update(name.as_bytes());
        hasher.update(b"\0");
        hasher.update(mtime_ns.to_le_bytes());
        hasher.update(size.to_le_bytes());
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

fn is_asset_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')
}

fn has_releasable_ext(name: &[u8]) -> bool {
    name.ends_with(b".js")
        || name.ends_with(b".css")
        || name.ends_with(b".woff2")
        || name.ends_with(b".svg")
}

/// Rewrite `(href|src)="/<name>.(js|css|woff2|svg)"` to `/v/<release>/<name>`.
pub fn rewrite_html_release(page: &[u8], release: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(page.len() + 512);
    let mut i = 0;
    while i < page.len() {
        let prefix_len = if page[i..].starts_with(b"href=\"/") {
            7
        } else if page[i..].starts_with(b"src=\"/") {
            6
        } else {
            0
        };
        if prefix_len > 0 {
            let start = i + prefix_len;
            let mut end = start;
            while end < page.len() && is_asset_ident(page[end]) {
                end += 1;
            }
            if end > start
                && end < page.len()
                && page[end] == b'"'
                && has_releasable_ext(&page[start..end])
            {
                out.extend_from_slice(&page[i..start]);
                out.extend_from_slice(b"v/");
                out.extend_from_slice(release.as_bytes());
                out.push(b'/');
                out.extend_from_slice(&page[start..=end]);
                i = end + 1;
                continue;
            }
        }
        out.push(page[i]);
        i += 1;
    }
    out
}

pub fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    if_none_match.split(',').any(|raw| {
        let trimmed = raw.trim();
        trimmed.strip_prefix("W/").unwrap_or(trimmed) == etag
    })
}

fn gzip_bytes(data: &[u8]) -> Bytes {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    let _ = encoder.write_all(data);
    Bytes::from(encoder.finish().unwrap_or_default())
}

#[derive(Clone)]
pub struct StaticAsset {
    pub mime: &'static str,
    pub compressible: bool,
    pub version: String,
    pub raw: Bytes,
    pub gzip: Option<Bytes>,
}

#[derive(Clone)]
pub struct ReleaseSnapshot {
    pub release: String,
    pub assets: HashMap<String, StaticAsset>,
}

struct CacheEntry {
    checked_at: Instant,
    snapshot: Arc<ReleaseSnapshot>,
}

pub struct StaticStore {
    web_root: PathBuf,
    ttl: Duration,
    cache: RwLock<Option<CacheEntry>>,
}

impl StaticStore {
    pub fn new(web_root: PathBuf, ttl: Duration) -> Self {
        Self {
            web_root,
            ttl,
            cache: RwLock::new(None),
        }
    }

    pub fn snapshot(&self) -> std::io::Result<Arc<ReleaseSnapshot>> {
        if !self.ttl.is_zero()
            && let Ok(guard) = self.cache.read()
            && let Some(entry) = guard.as_ref()
            && entry.checked_at.elapsed() < self.ttl
        {
            return Ok(Arc::clone(&entry.snapshot));
        }
        let prev = self
            .cache
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|e| Arc::clone(&e.snapshot)));
        let built = Arc::new(load_snapshot(&self.web_root, prev.as_deref())?);
        if let Ok(mut guard) = self.cache.write() {
            *guard = Some(CacheEntry {
                checked_at: Instant::now(),
                snapshot: Arc::clone(&built),
            });
        }
        Ok(built)
    }
}

fn file_mtime_ns(meta: &std::fs::Metadata) -> i128 {
    i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec())
}

fn build_asset(
    web_root: &Path,
    name: &str,
    mtime_ns: i128,
    size: u64,
    release: &str,
    previous: Option<&ReleaseSnapshot>,
) -> std::io::Result<Option<StaticAsset>> {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    let Some(mime) = mime_for_ext(ext) else {
        return Ok(None);
    };
    let is_page = ext == "html";
    let version = if is_page {
        release.to_owned()
    } else {
        format!("{mtime_ns:x}-{size:x}")
    };
    if let Some(existing) = previous
        .and_then(|p| p.assets.get(name))
        .filter(|a| a.version == version)
    {
        return Ok(Some(existing.clone()));
    }
    let mut raw = std::fs::read(web_root.join(name))?;
    if is_page {
        raw = rewrite_html_release(&raw, release);
    }
    let compressible = is_compressible(ext);
    let gzip = compressible.then(|| gzip_bytes(&raw));
    Ok(Some(StaticAsset {
        mime,
        compressible,
        version,
        raw: Bytes::from(raw),
        gzip,
    }))
}

fn load_snapshot(
    web_root: &Path,
    previous: Option<&ReleaseSnapshot>,
) -> std::io::Result<ReleaseSnapshot> {
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(web_root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = entry.path().metadata()?;
        entries.push((name, file_mtime_ns(&meta), meta.len(), meta.is_file()));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let hash_input: Vec<(String, i128, u64)> = entries
        .iter()
        .map(|(n, m, s, _)| (n.clone(), *m, *s))
        .collect();
    let release = compute_release_hash(&hash_input);
    if let Some(prev) = previous
        && prev.release == release
    {
        return Ok(prev.clone());
    }

    let mut assets = HashMap::new();
    for (name, mtime_ns, size, is_file) in entries {
        if is_file
            && let Some(asset) = build_asset(web_root, &name, mtime_ns, size, &release, previous)?
        {
            assets.insert(name, asset);
        }
    }
    Ok(ReleaseSnapshot { release, assets })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_and_released_paths() {
        assert_eq!(parse_static_path("/"), (None, "index.html"));
        assert_eq!(parse_static_path("/list.js?v=1"), (None, "list.js"));
        assert_eq!(
            parse_static_path("/v/0123456789ab/app.js"),
            (Some("0123456789ab"), "app.js")
        );
        assert_eq!(parse_static_path("/v/not-hex/app.js"), (None, "v/not-hex/app.js"));
    }

    #[test]
    fn rewrites_releasable_assets_only() {
        let html = br#"<link rel="stylesheet" href="/style.css"><img src="/icon.png"><script type="module" src="/app.js"></script><img src="/icon.svg">"#;
        let out = String::from_utf8(rewrite_html_release(html, "abc123def456")).unwrap();
        assert!(out.contains(r#"href="/v/abc123def456/style.css""#));
        assert!(out.contains(r#"src="/v/abc123def456/app.js""#));
        assert!(out.contains(r#"src="/v/abc123def456/icon.svg""#));
        assert!(out.contains(r#"src="/icon.png""#));
    }

    #[test]
    fn matches_strong_and_weak_etags() {
        assert!(etag_matches(r#"W/"abc-gz""#, r#""abc-gz""#));
        assert!(etag_matches(r#""other", "abc-gz""#, r#""abc-gz""#));
        assert!(!etag_matches(r#""other""#, r#""abc-gz""#));
    }
}
