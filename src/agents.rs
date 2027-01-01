use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::BytesMut;
use http::header::{CONNECTION, HeaderValue, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_EXTENSIONS, UPGRADE};
use http::{HeaderMap, Request, Response, StatusCode};
use http_body_util::Full;
use bytes::Bytes;
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, watch};

use crate::AppState;
use crate::auth;
use crate::ws_codec::{
    EXTENSION, FRAME_LIMIT, MESSAGE_LIMIT, MessageDecoder, OP_CLOSE, OP_PING, OP_PONG, OP_TEXT,
    PerMessageDeflate, WsMessage, accept_key, deflate_offered, encode_frame, take_frame,
};

const TRANSPORT_METHOD: &str = "agents/transport";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const SERVICE_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const CLIENT_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const OUTBOUND_QUEUE: usize = 64;

enum Outbound {
    Text(String),
    Pong(Vec<u8>),
    Close,
}

pub fn transport_line(login: &str, peer: &str) -> String {
    let payload = json!({
        "jsonrpc": "2.0",
        "method": TRANSPORT_METHOD,
        "params": {"via": "tailnet", "login": login, "peer": peer},
    });
    format!("{payload}\n")
}

/// Validate a client text frame before forwarding to Romacs's `service-relay.sock`.
/// Returns `Ok(true)` to forward, `Ok(false)` to silently drop forged transport frames,
/// or `Err` to close the connection on framing violations.
pub fn should_carry_client_line(text: &str) -> Result<bool, &'static str> {
    if text.len() > MESSAGE_LIMIT || text.contains(['\n', '\r']) {
        return Err("invalid line framing");
    }
    if let Ok(Value::Object(map)) = serde_json::from_str::<Value>(text)
        && map.get("method").and_then(Value::as_str) == Some(TRANSPORT_METHOD)
    {
        return Ok(false);
    }
    Ok(true)
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn plain_reply(status: StatusCode, body: &'static str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "text/plain")
        .header(http::header::CACHE_CONTROL, "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(Full::new(Bytes::from_static(body.as_bytes())))
        .expect("static response")
}

fn is_valid_ws_upgrade(headers: &HeaderMap) -> Option<&str> {
    let upgrade = header_str(headers, "upgrade")?;
    if !upgrade.eq_ignore_ascii_case("websocket") {
        return None;
    }
    let conn = header_str(headers, "connection")?;
    if !conn
        .split(',')
        .any(|tok| tok.trim().eq_ignore_ascii_case("upgrade"))
    {
        return None;
    }
    if header_str(headers, "sec-websocket-version") != Some("13") {
        return None;
    }
    let key = header_str(headers, "sec-websocket-key")?.trim();
    (!key.is_empty()).then_some(key)
}

struct UpgradeParams {
    login: String,
    peer: String,
    ws_key: String,
    use_deflate: bool,
}

fn validate_upgrade_request(
    headers: &HeaderMap,
    allowlist_path: &std::path::Path,
) -> Result<UpgradeParams, Response<Full<Bytes>>> {
    let allowed = match auth::read_allowlist(allowlist_path) {
        Ok(list) => list,
        Err(err) => {
            eprintln!("romacs-server: allowlist: {err}");
            Vec::new()
        }
    };
    let login = header_str(headers, "tailscale-user-login");
    let origin = header_str(headers, "origin");
    let authority = header_str(headers, "x-forwarded-host")
        .or_else(|| header_str(headers, "host"))
        .unwrap_or("");
    let login = auth::check_ws_access(login, origin, authority, &allowed)
        .map(str::to_owned)
        .map_err(|why| plain_reply(StatusCode::FORBIDDEN, why))?;
    let ws_key = is_valid_ws_upgrade(headers)
        .map(str::to_owned)
        .ok_or_else(|| plain_reply(StatusCode::BAD_REQUEST, "WebSocket upgrade required\n"))?;
    Ok(UpgradeParams {
        login,
        peer: header_str(headers, "tailscale-user-name").unwrap_or("").to_owned(),
        ws_key,
        use_deflate: header_str(headers, "sec-websocket-extensions").is_some_and(deflate_offered),
    })
}

async fn connect_and_identify(
    socket_path: &std::path::Path,
    login: &str,
    peer: &str,
) -> Result<UnixStream, Response<Full<Bytes>>> {
    let mut service = tokio::time::timeout(CONNECT_TIMEOUT, UnixStream::connect(socket_path))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or_else(|| {
            plain_reply(
                StatusCode::BAD_GATEWAY,
                "romacs agents service is not running\n",
            )
        })?;
    let ident = transport_line(login, peer);
    if !tokio::time::timeout(SERVICE_WRITE_TIMEOUT, service.write_all(ident.as_bytes()))
        .await
        .is_ok_and(|r| r.is_ok())
    {
        return Err(plain_reply(
            StatusCode::BAD_GATEWAY,
            "romacs agents service closed during handshake\n",
        ));
    }
    Ok(service)
}

pub async fn handle_agents_upgrade(
    req: Request<Incoming>,
    state: Arc<AppState>,
) -> Response<Full<Bytes>> {
    let params = match validate_upgrade_request(req.headers(), &state.config.allowlist_path) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let service = match connect_and_identify(
        &state.config.service_socket,
        &params.login,
        &params.peer,
    )
    .await
    {
        Ok(s) => s,
        Err(resp) => return resp,
    };

    let mut builder = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(UPGRADE, HeaderValue::from_static("websocket"))
        .header(CONNECTION, HeaderValue::from_static("Upgrade"))
        .header(SEC_WEBSOCKET_ACCEPT, accept_key(&params.ws_key));
    if params.use_deflate {
        builder = builder.header(SEC_WEBSOCKET_EXTENSIONS, HeaderValue::from_static(EXTENSION));
    }
    let (ping_interval, pong_timeout) = (state.config.ws_ping_interval, state.config.ws_pong_timeout);
    tokio::spawn(async move {
        if let Ok(upgraded) = hyper::upgrade::on(req).await {
            bridge_ws(
                TokioIo::new(upgraded),
                service,
                params.use_deflate,
                ping_interval,
                pong_timeout,
            )
            .await;
        }
    });
    builder.body(Full::new(Bytes::new())).expect("101 response")
}

async fn read_bounded_line<R: tokio::io::AsyncBufRead + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
) -> Option<String> {
    buf.clear();
    let limit = MESSAGE_LIMIT + 2;
    loop {
        let available = reader.fill_buf().await.ok()?;
        if available.is_empty() {
            return None;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos > MESSAGE_LIMIT + 1 {
                return None;
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            if buf.len() > MESSAGE_LIMIT {
                return None;
            }
            return String::from_utf8(std::mem::take(buf)).ok();
        }
        let n = available.len();
        if buf.len() + n > limit {
            return None;
        }
        buf.extend_from_slice(available);
        reader.consume(n);
    }
}

async fn forward_ws_message<W: tokio::io::AsyncWrite + Unpin>(
    msg: WsMessage,
    svc_write: &mut W,
    outbound: &mpsc::Sender<Outbound>,
) -> bool {
    match msg {
        WsMessage::Text(text) => match should_carry_client_line(&text) {
            Ok(true) => {
                let line = format!("{text}\n");
                tokio::time::timeout(SERVICE_WRITE_TIMEOUT, svc_write.write_all(line.as_bytes()))
                    .await
                    .is_ok_and(|r| r.is_ok())
            }
            Ok(false) => true,
            Err(_) => false,
        },
        WsMessage::Ping(payload) => outbound.send(Outbound::Pong(payload)).await.is_ok(),
        WsMessage::Pong(_) | WsMessage::Binary(_) => true,
        WsMessage::Close(_) => {
            let _ = outbound.try_send(Outbound::Close);
            false
        }
    }
}

async fn ws_to_service<R, W>(
    mut ws_read: R,
    mut svc_write: W,
    outbound: mpsc::Sender<Outbound>,
    activity: watch::Sender<Instant>,
    use_deflate: bool,
) where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut read_buf = BytesMut::with_capacity(16_384);
    let mut decoder = MessageDecoder::new(use_deflate, MESSAGE_LIMIT);
    while matches!(ws_read.read_buf(&mut read_buf).await, Ok(n) if n > 0) {
        let _ = activity.send(Instant::now());
        while let Ok(Some(frame)) = take_frame(&mut read_buf, true, FRAME_LIMIT) {
            match decoder.push_frame(frame) {
                Ok(Some(msg)) => {
                    if !forward_ws_message(msg, &mut svc_write, &outbound).await {
                        return;
                    }
                }
                Ok(None) => {}
                Err(_) => return,
            }
        }
    }
    let _ = svc_write.shutdown().await;
}

async fn service_to_outbound<R: tokio::io::AsyncRead + Unpin>(
    svc_read: R,
    outbound: mpsc::Sender<Outbound>,
) {
    let mut reader = BufReader::with_capacity(65_536, svc_read);
    let mut line_buf = Vec::with_capacity(4096);
    while let Some(line) = read_bounded_line(&mut reader, &mut line_buf).await {
        if outbound.send(Outbound::Text(line)).await.is_err() {
            return;
        }
    }
    let _ = outbound.send(Outbound::Close).await;
}

async fn write_ws_buf<W: tokio::io::AsyncWrite + Unpin>(
    ws_write: &mut W,
    buf: &mut BytesMut,
) -> bool {
    if buf.is_empty() {
        return true;
    }
    let ok = tokio::time::timeout(CLIENT_WRITE_TIMEOUT, ws_write.write_all(buf))
        .await
        .is_ok_and(|r| r.is_ok());
    buf.clear();
    ok
}

async fn send_outbound<W: tokio::io::AsyncWrite + Unpin>(
    msg: Option<Outbound>,
    ws_write: &mut W,
    deflater: &mut Option<PerMessageDeflate>,
    wire: &mut BytesMut,
) -> bool {
    match msg {
        Some(Outbound::Text(text)) => {
            if let Some(def) = deflater.as_mut() {
                if def.compress_frame(text.as_bytes(), wire).is_err() {
                    return false;
                }
            } else {
                encode_frame(0x80 | OP_TEXT, text.as_bytes(), wire);
            }
            write_ws_buf(ws_write, wire).await
        }
        Some(Outbound::Pong(payload)) => {
            encode_frame(0x80 | OP_PONG, &payload, wire);
            write_ws_buf(ws_write, wire).await
        }
        Some(Outbound::Close) | None => {
            encode_frame(0x80 | OP_CLOSE, &[], wire);
            let _ = write_ws_buf(ws_write, wire).await;
            let _ = ws_write.shutdown().await;
            false
        }
    }
}

async fn outbound_to_ws<W: tokio::io::AsyncWrite + Unpin>(
    mut ws_write: W,
    mut outbound: mpsc::Receiver<Outbound>,
    activity: watch::Receiver<Instant>,
    use_deflate: bool,
    ping_interval: Duration,
    pong_timeout: Duration,
) {
    let mut deflater = use_deflate.then(PerMessageDeflate::new);
    let mut wire = BytesMut::with_capacity(32_768);
    let mut awaiting_pong_since: Option<Instant> = None;
    let mut next_wake = tokio::time::Instant::now() + ping_interval;

    loop {
        let sleep = tokio::time::sleep_until(next_wake);
        tokio::pin!(sleep);
        tokio::select! {
            msg = outbound.recv() => {
                if !send_outbound(msg, &mut ws_write, &mut deflater, &mut wire).await {
                    return;
                }
            }
            () = &mut sleep => {
                let last_seen = *activity.borrow();
                if let Some(sent_at) = awaiting_pong_since {
                    if last_seen < sent_at && sent_at.elapsed() >= pong_timeout {
                        let _ = ws_write.shutdown().await;
                        return;
                    }
                    if last_seen >= sent_at {
                        awaiting_pong_since = None;
                    }
                }
                if awaiting_pong_since.is_none() {
                    encode_frame(0x80 | OP_PING, b"keepalive", &mut wire);
                    if !write_ws_buf(&mut ws_write, &mut wire).await {
                        return;
                    }
                    awaiting_pong_since = Some(Instant::now());
                    next_wake = tokio::time::Instant::now() + pong_timeout.min(ping_interval);
                } else {
                    next_wake = tokio::time::Instant::now() + pong_timeout;
                }
            }
        }
    }
}

async fn bridge_ws<S>(
    ws_io: S,
    service: UnixStream,
    use_deflate: bool,
    ping_interval: Duration,
    pong_timeout: Duration,
) where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (ws_read, ws_write) = tokio::io::split(ws_io);
    let (svc_read, svc_write) = service.into_split();
    let (out_tx, out_rx) = mpsc::channel::<Outbound>(OUTBOUND_QUEUE);
    let (act_tx, act_rx) = watch::channel(Instant::now());

    let client_side = ws_to_service(ws_read, svc_write, out_tx.clone(), act_tx, use_deflate);
    let server_side = async move {
        let reader = service_to_outbound(svc_read, out_tx);
        let writer = outbound_to_ws(
            ws_write,
            out_rx,
            act_rx,
            use_deflate,
            ping_interval,
            pong_timeout,
        );
        let _ = tokio::join!(reader, writer);
    };

    tokio::select! {
        _ = client_side => {}
        _ = server_side => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_forged_transport_and_multiline_frames() {
        assert_eq!(
            should_carry_client_line(
                r#"{"jsonrpc":"2.0","method":"agents/transport","params":{"login":"x"}}"#
            ),
            Ok(false)
        );
        assert_eq!(
            should_carry_client_line(r#"{"jsonrpc":"2.0","id":1,"method":"agents/hello"}"#),
            Ok(true)
        );
        assert!(should_carry_client_line("{\"id\":1}\n{\"id\":2}").is_err());
    }
}
