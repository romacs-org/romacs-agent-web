use std::convert::Infallible;
use std::future::Future;
use std::io::SeekFrom;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use http::header::{
    ACCEPT_ENCODING, ACCEPT_RANGES, CACHE_CONTROL, CONNECTION, CONTENT_ENCODING, CONTENT_LENGTH,
    CONTENT_RANGE, CONTENT_TYPE, ETAG, IF_NONE_MATCH, VARY,
};
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::body::{Body, Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use percent_encoding::percent_decode_str;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::UnixListener;
use tokio::sync::mpsc;

use crate::AppState;
use crate::agents;
use crate::media::{
    self, HEADER_BYTES, STREAM_CHUNK_BYTES, UploadError, create_upload_file, detect_upload_type,
    kind_label, limit_message, parse_content_length, parse_range_headers, upload_url,
};
use crate::static_files::{etag_matches, is_safe_asset_name, parse_static_path};
use crate::workflows::{self, WorkflowError};

pub type RespBody = BoxBody<Bytes, std::io::Error>;

const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(30);

struct ChannelBody {
    rx: mpsc::Receiver<Result<Bytes, std::io::Error>>,
}

impl Body for ChannelBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(Ok(bytes))) => Poll::Ready(Some(Ok(Frame::data(bytes)))),
            Poll::Ready(Some(Err(err))) => Poll::Ready(Some(Err(err))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

fn full_body(data: Bytes) -> RespBody {
    Full::new(data)
        .map_err(|never| match never {})
        .boxed()
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == key {
            let plus_as_space = v.replace('+', " ");
            return Some(percent_decode_str(&plus_as_space).decode_utf8_lossy().into_owned());
        }
    }
    None
}

fn reply_bytes(
    status: StatusCode,
    mime: &str,
    body: Bytes,
    cache: &str,
    head_only: bool,
) -> Response<RespBody> {
    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, mime)
        .header(CONTENT_LENGTH, body.len().to_string())
        .header(CACHE_CONTROL, cache)
        .header("X-Content-Type-Options", "nosniff");
    if status.as_u16() >= 400 {
        builder = builder.header(CONNECTION, "close");
    }
    let payload = if head_only { Bytes::new() } else { body };
    builder.body(full_body(payload)).expect("valid response")
}

fn reply_plain(status: StatusCode, text: &'static str, head_only: bool) -> Response<RespBody> {
    reply_bytes(status, "text/plain", Bytes::from_static(text.as_bytes()), "no-cache", head_only)
}

fn reply_json(status: StatusCode, value: &serde_json::Value) -> Response<RespBody> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    reply_bytes(
        status,
        "application/json; charset=utf-8",
        Bytes::from(body),
        "no-cache",
        false,
    )
}

async fn handle_workflows(query: &str, state: &Arc<AppState>) -> Response<RespBody> {
    let session = query_param(query, "id").unwrap_or_default();
    let state = Arc::clone(state);
    let result = tokio::task::spawn_blocking(move || {
        workflows::snapshot(&state.workflows, &state.config.sessions_dir, &session)
    })
    .await;
    match result {
        Ok(Ok(runs)) => reply_json(StatusCode::OK, &json!(runs)),
        Ok(Err(WorkflowError::Invalid(_))) => reply_json(
            StatusCode::BAD_REQUEST,
            &json!({"error": "Invalid session or manifest"}),
        ),
        Ok(Err(WorkflowError::Unavailable)) | Err(_) => reply_json(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({"error": "Workflow data unavailable"}),
        ),
    }
}

fn build_static_response(
    asset: &crate::static_files::StaticAsset,
    immutable: bool,
    headers: &HeaderMap,
    head_only: bool,
) -> Response<RespBody> {
    let cache = if immutable {
        "private, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    let accepts_gzip = header_str(headers, ACCEPT_ENCODING.as_str()).is_some_and(|v| v.contains("gzip"));
    let compress = asset.compressible && accepts_gzip && asset.gzip.is_some();
    let etag = if compress {
        format!("\"{}-gz\"", asset.version)
    } else {
        format!("\"{}\"", asset.version)
    };
    let mut builder = Response::builder()
        .header(CONTENT_TYPE, asset.mime)
        .header(CACHE_CONTROL, cache)
        .header("X-Content-Type-Options", "nosniff")
        .header(ETAG, &etag);
    if asset.compressible {
        builder = builder.header(VARY, "Accept-Encoding");
    }
    if header_str(headers, IF_NONE_MATCH.as_str()).is_some_and(|inm| etag_matches(inm, &etag)) {
        return builder
            .status(StatusCode::NOT_MODIFIED)
            .body(full_body(Bytes::new()))
            .expect("304 response");
    }
    let body = if compress {
        builder = builder.header(CONTENT_ENCODING, "gzip");
        asset.gzip.clone().unwrap_or_else(|| asset.raw.clone())
    } else {
        asset.raw.clone()
    };
    let payload = if head_only { Bytes::new() } else { body.clone() };
    builder
        .header(CONTENT_LENGTH, body.len().to_string())
        .status(StatusCode::OK)
        .body(full_body(payload))
        .expect("static response")
}

async fn handle_static(
    raw_path: &str,
    headers: &HeaderMap,
    head_only: bool,
    state: &Arc<AppState>,
) -> Response<RespBody> {
    let (asked_release, rel) = parse_static_path(raw_path);
    if !is_safe_asset_name(rel) {
        return reply_plain(StatusCode::NOT_FOUND, "Not found\n", head_only);
    }
    let state_clone = Arc::clone(state);
    let Ok(Ok(snapshot)) = tokio::task::spawn_blocking(move || state_clone.statics.snapshot()).await
    else {
        return reply_plain(StatusCode::INTERNAL_SERVER_ERROR, "Static error\n", head_only);
    };
    let Some(asset) = snapshot.assets.get(rel) else {
        return reply_plain(StatusCode::NOT_FOUND, "Not found\n", head_only);
    };
    build_static_response(
        asset,
        asked_release == Some(snapshot.release.as_str()),
        headers,
        head_only,
    )
}

fn spawn_file_stream(std_file: std::fs::File, start: u64, length: u64) -> RespBody {
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    tokio::spawn(async move {
        let mut file = tokio::fs::File::from_std(std_file);
        if let Err(err) = file.seek(SeekFrom::Start(start)).await {
            let _ = tx.send(Err(err)).await;
            return;
        }
        let mut remaining = length;
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        while remaining > 0 {
            let want = (remaining as usize).min(buf.len());
            match file.read(&mut buf[..want]).await {
                Ok(0) => {
                    let _ = tx
                        .send(Err(std::io::Error::new(
                            std::io::ErrorKind::UnexpectedEof,
                            "short file read",
                        )))
                        .await;
                    return;
                }
                Ok(n) => {
                    remaining -= n as u64;
                    if tx.send(Ok(Bytes::copy_from_slice(&buf[..n]))).await.is_err() {
                        return;
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(err)).await;
                    return;
                }
            }
        }
    });
    ChannelBody { rx }.boxed()
}

fn reply_range_unsatisfiable(total_size: u64, head_only: bool) -> Response<RespBody> {
    Response::builder()
        .status(StatusCode::RANGE_NOT_SATISFIABLE)
        .header(CONNECTION, "close")
        .header(CONTENT_TYPE, "text/plain")
        .header(CONTENT_LENGTH, "22")
        .header(CACHE_CONTROL, "no-cache")
        .header("X-Content-Type-Options", "nosniff")
        .header(ACCEPT_RANGES, "bytes")
        .header(CONTENT_RANGE, format!("bytes */{total_size}"))
        .body(full_body(if head_only {
            Bytes::new()
        } else {
            Bytes::from_static(b"Range not satisfiable\n")
        }))
        .expect("416 response")
}

async fn handle_media(
    query: &str,
    headers: &HeaderMap,
    image: bool,
    head_only: bool,
) -> Response<RespBody> {
    let raw_path = query_param(query, "path").unwrap_or_default();
    let opened = tokio::task::spawn_blocking(move || media::open_media_file(&raw_path, image))
        .await
        .ok()
        .flatten();
    let Some((std_file, media_type, total_size)) = opened else {
        return reply_plain(StatusCode::NOT_FOUND, "Not found\n", head_only);
    };
    let Ok(byte_range) = parse_range_headers(headers, total_size) else {
        return reply_range_unsatisfiable(total_size, head_only);
    };
    let (status, start, length, content_range) = match byte_range {
        None => (StatusCode::OK, 0, total_size, None),
        Some(r) => (StatusCode::PARTIAL_CONTENT, r.start, r.length(), Some(r.content_range())),
    };
    let mut builder = Response::builder()
        .status(status)
        .header(CONTENT_TYPE, media_type.mime)
        .header(CONTENT_LENGTH, length.to_string())
        .header(CACHE_CONTROL, "private, max-age=3600")
        .header("X-Content-Type-Options", "nosniff")
        .header(ACCEPT_RANGES, "bytes");
    if let Some(cr) = content_range {
        builder = builder.header(CONTENT_RANGE, cr);
    }
    let body = if head_only {
        full_body(Bytes::new())
    } else {
        spawn_file_stream(std_file, start, length)
    };
    builder.body(body).expect("media response")
}

async fn read_upload_head(
    body: &mut Incoming,
    expected_len: u64,
) -> Result<(Vec<u8>, Vec<u8>, u64), UploadError> {
    let head_want = (expected_len as usize).min(HEADER_BYTES);
    let mut head = Vec::with_capacity(head_want);
    let mut leftover = Vec::new();
    let mut total_read = 0u64;
    while head.len() < head_want {
        let frame = body
            .frame()
            .await
            .ok_or_else(|| UploadError::BadRequest("Incomplete upload".into()))?
            .map_err(|_| UploadError::BadRequest("Incomplete upload".into()))?;
        let Ok(chunk) = frame.into_data() else {
            continue;
        };
        total_read += chunk.len() as u64;
        if total_read > expected_len {
            return Err(UploadError::BadRequest("Upload exceeded Content-Length".into()));
        }
        let need = head_want - head.len();
        if chunk.len() <= need {
            head.extend_from_slice(&chunk);
        } else {
            head.extend_from_slice(&chunk[..need]);
            leftover.extend_from_slice(&chunk[need..]);
        }
    }
    Ok((head, leftover, total_read))
}

async fn stream_upload_to_file(
    std_file: std::fs::File,
    head: &[u8],
    leftover: &[u8],
    body: &mut Incoming,
    mut total_read: u64,
    expected_len: u64,
) -> Result<(), UploadError> {
    let io_err = |_| UploadError::Io("Could not save upload".into());
    let mut file = tokio::fs::File::from_std(std_file);
    file.write_all(head).await.map_err(io_err)?;
    if !leftover.is_empty() {
        file.write_all(leftover).await.map_err(io_err)?;
    }
    while total_read < expected_len {
        let frame = body
            .frame()
            .await
            .ok_or_else(|| UploadError::BadRequest("Incomplete upload".into()))?
            .map_err(|_| UploadError::BadRequest("Incomplete upload".into()))?;
        let Ok(chunk) = frame.into_data() else {
            continue;
        };
        total_read += chunk.len() as u64;
        if total_read > expected_len {
            return Err(UploadError::BadRequest("Upload exceeded Content-Length".into()));
        }
        file.write_all(&chunk).await.map_err(io_err)?;
    }
    file.flush().await.map_err(io_err)
}

async fn save_upload_body(
    mut body: Incoming,
    expected_len: u64,
    content_type: &str,
    state: &AppState,
) -> Result<(std::path::PathBuf, media::MediaType), UploadError> {
    let limits = state.config.upload_limits;
    if expected_len > limits.max_limit() {
        return Err(UploadError::TooLarge(limit_message("Upload", limits.max_limit())));
    }
    let (head, leftover, total_read) = read_upload_head(&mut body, expected_len).await?;
    let detected = detect_upload_type(&head, content_type).ok_or_else(|| {
        UploadError::BadRequest(
            "Unsupported media format (use PNG, JPEG, GIF, WebP, WAV, MP3, OGG, M4A, MP4, or WebM)"
                .into(),
        )
    })?;
    let kind_limit = limits.for_kind(detected.kind);
    if expected_len > kind_limit {
        return Err(UploadError::TooLarge(limit_message(
            kind_label(detected.kind),
            kind_limit,
        )));
    }
    let (upload_dir, ext) = (state.config.upload_dir.clone(), detected.ext);
    let (dest, std_file) = tokio::task::spawn_blocking(move || create_upload_file(&upload_dir, ext))
        .await
        .map_err(|_| UploadError::Io("Could not save upload".into()))?
        .map_err(|_| UploadError::Io("Could not save upload".into()))?;
    if let Err(err) =
        stream_upload_to_file(std_file, &head, &leftover, &mut body, total_read, expected_len).await
    {
        let _ = tokio::fs::remove_file(&dest).await;
        return Err(err);
    }
    Ok((dest, detected))
}

async fn handle_upload(req: Request<Incoming>, state: &Arc<AppState>) -> Response<RespBody> {
    let expected_len = match parse_content_length(req.headers()) {
        Ok(n) => n,
        Err(UploadError::BadRequest(msg)) => {
            return reply_json(StatusCode::BAD_REQUEST, &json!({"error": msg}));
        }
        Err(_) => {
            return reply_json(
                StatusCode::BAD_REQUEST,
                &json!({"error": "Invalid Content-Length"}),
            );
        }
    };
    let content_type = header_str(req.headers(), "content-type")
        .unwrap_or("")
        .to_owned();
    match save_upload_body(req.into_body(), expected_len, &content_type, state).await {
        Ok((dest, mt)) => {
            let path = dest.to_string_lossy().into_owned();
            let url = upload_url(&dest, mt);
            reply_json(StatusCode::OK, &json!({"path": path, "url": url}))
        }
        Err(UploadError::TooLarge(msg)) => {
            reply_json(StatusCode::PAYLOAD_TOO_LARGE, &json!({"error": msg}))
        }
        Err(UploadError::BadRequest(msg)) => {
            reply_json(StatusCode::BAD_REQUEST, &json!({"error": msg}))
        }
        Err(UploadError::Io(msg)) => {
            reply_json(StatusCode::INTERNAL_SERVER_ERROR, &json!({"error": msg}))
        }
    }
}

pub async fn route_request(
    req: Request<Incoming>,
    state: Arc<AppState>,
) -> Result<Response<RespBody>, Infallible> {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let path = uri.path();

    if method == Method::GET && path == "/agents" {
        let resp = agents::handle_agents_upgrade(req, state).await;
        return Ok(resp.map(|b| b.map_err(|never| match never {}).boxed()));
    }

    let head_only = method == Method::HEAD;
    let login = header_str(req.headers(), "tailscale-user-login");
    if !state.owner.is_owner(login).await {
        return Ok(reply_plain(StatusCode::FORBIDDEN, "Forbidden\n", head_only));
    }

    match method {
        Method::GET | Method::HEAD => {
            let query = uri.query().unwrap_or("");
            let resp = match path {
                "/workflows" if !head_only => handle_workflows(query, &state).await,
                "/image" => handle_media(query, req.headers(), true, head_only).await,
                "/media" => handle_media(query, req.headers(), false, head_only).await,
                _ => {
                    let full_path = uri
                        .path_and_query()
                        .map(|pq| pq.as_str())
                        .unwrap_or(path);
                    handle_static(full_path, req.headers(), head_only, &state).await
                }
            };
            Ok(resp)
        }
        Method::POST => {
            if path != "/upload" {
                return Ok(reply_plain(StatusCode::NOT_FOUND, "Not found\n", false));
            }
            Ok(handle_upload(req, &state).await)
        }
        _ => Ok(reply_plain(
            StatusCode::METHOD_NOT_ALLOWED,
            "Method not allowed\n",
            false,
        )),
    }
}

pub async fn serve_listener<F: Future<Output = ()>>(
    listener: UnixListener,
    state: Arc<AppState>,
    shutdown: F,
) {
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            accepted = listener.accept() => {
                let (stream, _) = match accepted {
                    Ok(pair) => pair,
                    Err(err) => {
                        eprintln!("romacs-server: accept: {err}");
                        tokio::time::sleep(Duration::from_millis(100)).await;
                        continue;
                    }
                };
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let io = TokioIo::new(stream);
                    let svc = service_fn(move |req| route_request(req, Arc::clone(&state)));
                    let _ = http1::Builder::new()
                        .timer(TokioTimer::new())
                        .keep_alive(true)
                        .header_read_timeout(HEADER_READ_TIMEOUT)
                        .serve_connection(io, svc)
                        .with_upgrades()
                        .await;
                });
            }
        }
    }
}
