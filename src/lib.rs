#![forbid(unsafe_code)]

pub mod agents;
pub mod auth;
pub mod http_server;
pub mod media;
pub mod static_files;
pub mod workflows;
pub mod ws_codec;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use auth::OwnerResolver;
use media::UploadLimits;
use static_files::StaticStore;
use workflows::WorkflowCache;

pub struct ServerConfig {
    pub web_root: PathBuf,
    pub service_socket: PathBuf,
    pub allowlist_path: PathBuf,
    pub sessions_dir: PathBuf,
    pub upload_dir: PathBuf,
    pub upload_limits: UploadLimits,
    pub static_cache_ttl: Duration,
    pub ws_ping_interval: Duration,
    pub ws_pong_timeout: Duration,
}

pub struct AppState {
    pub config: ServerConfig,
    pub owner: OwnerResolver,
    pub statics: StaticStore,
    pub workflows: WorkflowCache,
}

impl AppState {
    pub fn new(config: ServerConfig, owner: OwnerResolver) -> Arc<Self> {
        let statics = StaticStore::new(config.web_root.clone(), config.static_cache_ttl);
        Arc::new(Self {
            config,
            owner,
            statics,
            workflows: WorkflowCache::default(),
        })
    }
}

pub fn xdg_path(var: &str, default: PathBuf) -> PathBuf {
    match std::env::var_os(var) {
        Some(val) if !val.is_empty() => {
            let p = PathBuf::from(val);
            if p.is_absolute() { p } else { default }
        }
        _ => default,
    }
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

pub fn default_runtime_dir() -> PathBuf {
    let uid = rustix::process::geteuid().as_raw();
    xdg_path("XDG_RUNTIME_DIR", PathBuf::from(format!("/run/user/{uid}")))
}

pub fn default_config(web_root: PathBuf) -> ServerConfig {
    let home = home_dir();
    let runtime = default_runtime_dir();
    let cache = xdg_path("XDG_CACHE_HOME", home.join(".cache"));
    let state = xdg_path("XDG_STATE_HOME", home.join(".local/state"));
    let cfg = xdg_path("XDG_CONFIG_HOME", home.join(".config"));
    let service_socket = std::env::var_os("ROMACS_AGENT_SERVICE")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| runtime.join("romacs/agents/service/service-relay.sock"));

    ServerConfig {
        web_root,
        service_socket,
        allowlist_path: cfg.join("romacs/relay.json"),
        sessions_dir: state.join("romacs/agents"),
        upload_dir: cache.join("romacs-tailnet/uploads"),
        upload_limits: UploadLimits::default(),
        static_cache_ttl: Duration::from_secs(1),
        ws_ping_interval: Duration::from_secs(20),
        ws_pong_timeout: Duration::from_secs(15),
    }
}

pub fn default_listen_socket() -> PathBuf {
    default_runtime_dir().join("romacs-tailnet/http.sock")
}

pub fn default_web_root() -> PathBuf {
    if let Some(root) = std::env::var_os("ROMACS_WEB_ROOT").filter(|v| !v.is_empty()) {
        return PathBuf::from(root).join("web");
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1) {
            let candidate = ancestor.join("web");
            if candidate.join("index.html").is_file() {
                return candidate;
            }
        }
    }
    Path::new("web").to_path_buf()
}
