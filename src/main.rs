#![forbid(unsafe_code)]

use std::fs::{File, OpenOptions};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
use std::os::unix::net::UnixStream as StdUnixStream;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use romacs_server::auth::OwnerResolver;
use romacs_server::{
    AppState, default_config, default_listen_socket, default_web_root, http_server,
};
use socket2::{Domain, SockAddr, Socket, Type};
use tokio::net::UnixListener;

const LISTEN_BACKLOG: i32 = 4096;

struct CliOptions {
    listen_socket: PathBuf,
    service_socket: Option<PathBuf>,
    web_root: Option<PathBuf>,
    allowlist_path: Option<PathBuf>,
}

fn parse_args() -> Result<CliOptions, String> {
    let mut args = std::env::args().skip(1);
    let mut listen_socket = None;
    let mut service_socket = None;
    let mut web_root = None;
    let mut allowlist_path = None;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--service" => {
                service_socket = Some(PathBuf::from(
                    args.next().ok_or("--service requires a path")?,
                ));
            }
            "--web-root" => {
                web_root = Some(PathBuf::from(
                    args.next().ok_or("--web-root requires a path")?,
                ));
            }
            "--allowlist" => {
                allowlist_path = Some(PathBuf::from(
                    args.next().ok_or("--allowlist requires a path")?,
                ));
            }
            "-h" | "--help" => {
                return Err(
                    "usage: romacs-server [SOCKET] [--service PATH] [--web-root PATH] [--allowlist PATH]"
                        .into(),
                );
            }
            other if !other.starts_with('-') && listen_socket.is_none() => {
                listen_socket = Some(PathBuf::from(other));
            }
            other => return Err(format!("unexpected argument: {other}")),
        }
    }

    Ok(CliOptions {
        listen_socket: listen_socket.unwrap_or_else(default_listen_socket),
        service_socket,
        web_root,
        allowlist_path,
    })
}

/// Bind a private `0600` Unix listener with backlog 4096 while holding `<socket>.lock`.
/// Refuses to replace non-socket files or live sockets.
pub fn bind_locked_listener(path: &Path) -> Result<(UnixListener, File), String> {
    if let Some(parent) = path.parent() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let mut lock_os = path.as_os_str().to_owned();
    lock_os.push(".lock");
    let lock_path = PathBuf::from(lock_os);
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("{}: {e}", lock_path.display()))?;
    lock.try_lock()
        .map_err(|_| format!("{}: already locked by another instance", path.display()))?;

    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if !meta.file_type().is_socket() {
            return Err(format!("{}: exists and is not a socket", path.display()));
        }
        match StdUnixStream::connect(path) {
            Ok(_) => return Err(format!("Already listening on {}", path.display())),
            Err(err) if err.kind() == std::io::ErrorKind::ConnectionRefused => {
                std::fs::remove_file(path).map_err(|e| format!("{}: {e}", path.display()))?;
            }
            Err(err) => return Err(format!("{}: {err}", path.display())),
        }
    }

    let socket = Socket::new(Domain::UNIX, Type::STREAM, None)
        .map_err(|e| format!("unix socket: {e}"))?;
    let addr = SockAddr::unix(path).map_err(|e| format!("{}: {e}", path.display()))?;
    socket
        .bind(&addr)
        .map_err(|e| format!("{}: {e}", path.display()))?;
    socket
        .listen(LISTEN_BACKLOG)
        .map_err(|e| format!("listen {}: {e}", path.display()))?;
    socket
        .set_nonblocking(true)
        .map_err(|e| format!("nonblocking {}: {e}", path.display()))?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| format!("chmod {}: {e}", path.display()))?;

    let std_listener: std::os::unix::net::UnixListener = socket.into();
    let listener =
        UnixListener::from_std(std_listener).map_err(|e| format!("tokio listener: {e}"))?;
    Ok((listener, lock))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[tokio::main(worker_threads = 4)]
async fn main() {
    let opts = match parse_args() {
        Ok(opts) => opts,
        Err(msg) => {
            eprintln!("romacs-server: {msg}");
            std::process::exit(1);
        }
    };

    let mut config = default_config(opts.web_root.unwrap_or_else(default_web_root));
    if let Some(svc) = opts.service_socket {
        config.service_socket = svc;
    }
    if let Some(allow) = opts.allowlist_path {
        config.allowlist_path = allow;
    }

    let (listener, _lock) = match bind_locked_listener(&opts.listen_socket) {
        Ok(pair) => pair,
        Err(err) => {
            eprintln!("romacs-server: {err}");
            std::process::exit(1);
        }
    };

    let state = AppState::new(config, OwnerResolver::from_tailscale());

    // Pre-warm owner lookup and static asset cache in the background so the
    // first mobile connection hits warm memory instead of waiting on tailscale/disk.
    let warm_state = Arc::clone(&state);
    tokio::spawn(async move {
        let _ = warm_state.owner.resolve().await;
        let _ = tokio::task::spawn_blocking(move || warm_state.statics.snapshot()).await;
    });

    http_server::serve_listener(listener, state, shutdown_signal()).await;
}
