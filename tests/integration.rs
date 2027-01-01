use std::collections::HashMap;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::{BufMut, BytesMut};
use flate2::read::GzDecoder;
use romacs_server::auth::OwnerResolver;
use romacs_server::media::UploadLimits;
use romacs_server::ws_codec::{
    FRAME_LIMIT, MESSAGE_LIMIT, MessageDecoder, OP_PING, OP_TEXT, WsMessage, take_frame,
    unmask_in_place,
};
use romacs_server::{AppState, ServerConfig, http_server};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::oneshot;

const PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
const WAV_BYTES: &[u8] = b"RIFF\x24\x00\x00\x00WAVEfmt \x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00";
const MP4_BYTES: &[u8] = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41\x00\x00\x00\x00\x00\x00\x00\x00";

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(prefix: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "romacs-server-test-{prefix}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

struct TestHarness {
    _dir: TempDir,
    root: PathBuf,
    http_sock: PathBuf,
    service_sock: PathBuf,
    upload_dir: PathBuf,
    sessions_dir: PathBuf,
    shutdown: Option<oneshot::Sender<()>>,
}

impl TestHarness {
    async fn start(web_root: PathBuf, owner: OwnerResolver, limits: UploadLimits) -> Self {
        Self::start_with_ping(
            web_root,
            owner,
            limits,
            Duration::from_secs(20),
            Duration::from_secs(15),
        )
        .await
    }

    async fn start_with_ping(
        web_root: PathBuf,
        owner: OwnerResolver,
        upload_limits: UploadLimits,
        ws_ping_interval: Duration,
        ws_pong_timeout: Duration,
    ) -> Self {
        let dir = TempDir::new("int");
        let root = dir.path.clone();
        let http_sock = root.join("http.sock");
        let service_sock = root.join("service-relay.sock");
        let upload_dir = root.join("uploads");
        let sessions_dir = root.join("agents");
        let allowlist_path = root.join("relay.json");
        std::fs::write(&allowlist_path, r#"{"allow":["owner@example"]}"#).unwrap();

        let config = ServerConfig {
            web_root,
            service_socket: service_sock.clone(),
            allowlist_path: allowlist_path.clone(),
            sessions_dir: sessions_dir.clone(),
            upload_dir: upload_dir.clone(),
            upload_limits,
            static_cache_ttl: Duration::ZERO,
            ws_ping_interval,
            ws_pong_timeout,
        };
        let state = AppState::new(config, owner);
        let listener = UnixListener::bind(&http_sock).unwrap();
        let (tx, rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            http_server::serve_listener(listener, state, async move {
                let _ = rx.await;
            })
            .await;
        });

        Self {
            _dir: dir,
            root,
            http_sock,
            service_sock,
            upload_dir,
            sessions_dir,
            shutdown: Some(tx),
        }
    }
}

impl Drop for TestHarness {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

async fn send_raw(sock_path: &Path, request: &[u8]) -> Vec<u8> {
    let mut stream = UnixStream::connect(sock_path).await.unwrap();
    stream.write_all(request).await.unwrap();
    let mut out = Vec::new();
    stream.read_to_end(&mut out).await.unwrap();
    out
}

fn parse_http(raw: &[u8]) -> (u16, HashMap<String, String>, Vec<u8>) {
    let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = String::from_utf8_lossy(&raw[..sep]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap();
    let status: u16 = status_line.split_whitespace().nth(1).unwrap().parse().unwrap();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }
    (status, headers, raw[sep + 4..].to_vec())
}

fn gunzip(data: &[u8]) -> Vec<u8> {
    let mut decoder = GzDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).unwrap();
    out
}

fn client_ws_frame(first: u8, payload: &[u8]) -> BytesMut {
    let key = [0x12, 0x34, 0x56, 0x78];
    let mut out = BytesMut::new();
    out.put_u8(first);
    let len = payload.len();
    if len < 126 {
        out.put_u8(0x80 | len as u8);
    } else if len < 65_536 {
        out.put_u8(0x80 | 126);
        out.put_u16(len as u16);
    } else {
        out.put_u8(0x80 | 127);
        out.put_u64(len as u64);
    }
    out.extend_from_slice(&key);
    let mut masked = payload.to_vec();
    unmask_in_place(&mut masked, key);
    out.extend_from_slice(&masked);
    out
}

#[tokio::test]
async fn static_files_compress_revalidate_and_support_keepalive() {
    let dir = TempDir::new("static");
    let script = dir.path.join("app.js");
    let index = dir.path.join("index.html");
    let image = dir.path.join("icon.png");
    let font = dir.path.join("iosevka.woff2");
    std::fs::write(&script, "export const word = 'session';\n".repeat(40)).unwrap();
    std::fs::write(&index, r#"<script type="module" src="/app.js"></script>"#).unwrap();
    std::fs::write(&image, PNG_BYTES).unwrap();
    std::fs::write(&font, b"wOF2").unwrap();

    let h = TestHarness::start(
        dir.path.clone(),
        OwnerResolver::fixed("owner@example"),
        UploadLimits::default(),
    )
    .await;

    // Unauthenticated rejected.
    let (status, _, _) = parse_http(
        &send_raw(
            &h.http_sock,
            b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
        )
        .await,
    );
    assert_eq!(status, 403);

    // Page rewrites release URLs and serves immutable release assets.
    let (status, headers, page) = parse_http(
        &send_raw(
            &h.http_sock,
            b"GET / HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n",
        )
        .await,
    );
    assert_eq!(status, 200);
    assert_eq!(headers["cache-control"], "no-cache");
    let page_str = String::from_utf8(page).unwrap();
    let start = page_str.find("/v/").unwrap();
    let release = &page_str[start + 3..start + 15];

    let req = format!(
        "GET /v/{release}/app.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nAccept-Encoding: gzip\r\nConnection: close\r\n\r\n"
    );
    let (status, packed, gz_body) = parse_http(&send_raw(&h.http_sock, req.as_bytes()).await);
    assert_eq!(status, 200);
    assert_eq!(packed["content-encoding"], "gzip");
    assert_eq!(packed["cache-control"], "private, max-age=31536000, immutable");
    assert_eq!(packed["vary"], "Accept-Encoding");
    assert_eq!(gunzip(&gz_body), std::fs::read(&script).unwrap());

    // Weak ETag match returns 304.
    let reval = format!(
        "GET /v/{release}/app.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nAccept-Encoding: gzip\r\nIf-None-Match: W/{}\r\nConnection: close\r\n\r\n",
        packed["etag"]
    );
    let (status, _, body) = parse_http(&send_raw(&h.http_sock, reval.as_bytes()).await);
    assert_eq!(status, 304);
    assert!(body.is_empty());

    // HTTP/1.1 Keep-Alive serves multiple requests on one Unix socket!
    let mut conn = UnixStream::connect(&h.http_sock).await.unwrap();
    conn.write_all(
        b"GET /icon.png HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\n\r\n\
          GET /iosevka.woff2 HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n",
    )
    .await
    .unwrap();
    let mut both = Vec::new();
    conn.read_to_end(&mut both).await.unwrap();
    let text = String::from_utf8_lossy(&both);
    assert_eq!(text.matches("HTTP/1.1 200 OK").count(), 2);
}

#[tokio::test]
async fn lazy_owner_lookup_fails_closed_then_caches() {
    let dir = TempDir::new("owner");
    std::fs::write(dir.path.join("app.js"), "ok").unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_ref = Arc::clone(&calls);
    let resolver = OwnerResolver::with_lookup(move || {
        let n = calls_ref.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move { (n >= 1).then(|| "owner@example".to_owned()) })
    });
    let h = TestHarness::start(dir.path.clone(), resolver, UploadLimits::default()).await;

    let req = b"GET /app.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n";
    assert_eq!(parse_http(&send_raw(&h.http_sock, req).await).0, 403);
    assert_eq!(parse_http(&send_raw(&h.http_sock, req).await).0, 200);
    assert_eq!(parse_http(&send_raw(&h.http_sock, req).await).0, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn upload_media_range_streaming_and_limits() {
    let dir = TempDir::new("media");
    let limits = UploadLimits {
        image: 64,
        audio: 256 * 1024,
        video: 256,
    };
    let h = TestHarness::start(dir.path.clone(), OwnerResolver::fixed("owner@example"), limits).await;

    // Upload 200 KiB WAV across chunk boundaries.
    let mut wav = WAV_BYTES[..12].to_vec();
    for i in 0..(200 * 1024) {
        wav.push((i % 251) as u8);
    }
    let mut req = format!(
        "POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        wav.len()
    )
    .into_bytes();
    req.extend_from_slice(&wav);
    let (status, _, body) = parse_http(&send_raw(&h.http_sock, &req).await);
    assert_eq!(status, 200);
    let payload: Value = serde_json::from_slice(&body).unwrap();
    let saved = PathBuf::from(payload["path"].as_str().unwrap());
    let url = payload["url"].as_str().unwrap();
    assert_eq!(std::fs::metadata(&saved).unwrap().permissions().mode() & 0o777, 0o600);
    assert!(url.starts_with("/media?path="));

    // Byte range across 64 KiB chunk boundary.
    let range_req = format!(
        "GET {url} HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nRange: bytes=60000-140000\r\nConnection: close\r\n\r\n"
    );
    let (status, headers, slice) = parse_http(&send_raw(&h.http_sock, range_req.as_bytes()).await);
    assert_eq!(status, 206);
    assert_eq!(headers["content-range"], format!("bytes 60000-140000/{}", wav.len()));
    assert_eq!(slice, wav[60000..=140000]);

    // Unsatisfiable range returns 416.
    let bad_range = format!(
        "GET {url} HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nRange: bytes=0-1, 2-3\r\nConnection: close\r\n\r\n"
    );
    let (status, headers, _) = parse_http(&send_raw(&h.http_sock, bad_range.as_bytes()).await);
    assert_eq!(status, 416);
    assert_eq!(headers["content-range"], format!("bytes */{}", wav.len()));

    // Over-limit image returns 413 and leaves no extra file.
    let over = [PNG_BYTES, &[0u8; 41]].concat();
    let mut over_req = format!(
        "POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        over.len()
    )
    .into_bytes();
    over_req.extend_from_slice(&over);
    assert_eq!(parse_http(&send_raw(&h.http_sock, &over_req).await).0, 413);
    assert_eq!(std::fs::read_dir(&h.upload_dir).unwrap().count(), 1);

    // Cross-endpoint isolation: /image rejects WAV.
    let wrong = format!(
        "GET /image?path={} HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n",
        saved.display()
    );
    assert_eq!(parse_http(&send_raw(&h.http_sock, wrong.as_bytes()).await).0, 404);

    // Video within limit succeeds.
    let mut mp4_req = format!(
        "POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        MP4_BYTES.len()
    )
    .into_bytes();
    mp4_req.extend_from_slice(MP4_BYTES);
    assert_eq!(parse_http(&send_raw(&h.http_sock, &mp4_req).await).0, 200);
}

#[tokio::test]
async fn workflow_endpoint_folds_journal_and_detects_replacements() {
    let dir = TempDir::new("wf");
    let h = TestHarness::start(
        dir.path.clone(),
        OwnerResolver::fixed("owner@example"),
        UploadLimits::default(),
    )
    .await;

    let session = "00000000-0000-4000-8000-000000000001";
    let sess_dir = h.sessions_dir.join(session);
    std::fs::create_dir_all(&sess_dir).unwrap();
    let manifest = json!({
        "id": session,
        "harness": "claude",
        "harnessSession": session,
        "configDir": h.root.to_string_lossy(),
        "cwd": "/my/project_1/",
    });
    std::fs::write(sess_dir.join("manifest.json"), manifest.to_string()).unwrap();

    let run_dir = h
        .root
        .join("projects/-my-project-1")
        .join(session)
        .join("subagents/workflows/wf_123-abc");
    std::fs::create_dir_all(&run_dir).unwrap();
    let journal = concat!(
        r#"{"type":"started","agentId":"a1","label":"check","phase":"Review"}"#, "\n",
        r#"{"type":"started","agentId":"a2","label":"check","phase":"Review"}"#, "\n",
        r#"{"type":"result","agentId":"a1","result":"private"}"#, "\n",
        r#"{"type":"res"#,
    );
    std::fs::write(run_dir.join("journal.jsonl"), journal).unwrap();
    std::fs::write(
        run_dir.join("agent-a2.jsonl"),
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"path":"private"}}]}}"#,
    )
    .unwrap();

    let req = format!(
        "GET /workflows?id={session} HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n"
    );
    let (status, _, body) = parse_http(&send_raw(&h.http_sock, req.as_bytes()).await);
    assert_eq!(status, 200);
    assert!(!String::from_utf8_lossy(&body).contains("private"));
    let runs: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(runs[0]["total"], 2);
    assert_eq!(runs[0]["finished"], 1);
    assert_eq!(runs[0]["workers"][0]["activity"], "Read");

    // Invalid session UUID -> 400.
    let bad = b"GET /workflows?id=../bad HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n";
    assert_eq!(parse_http(&send_raw(&h.http_sock, bad).await).0, 400);
}

#[tokio::test]
async fn agents_websocket_bridges_directly_with_deflate_auth_and_transport() {
    let dir = TempDir::new("ws");
    let h = TestHarness::start(
        dir.path.clone(),
        OwnerResolver::fixed("owner@example"),
        UploadLimits::default(),
    )
    .await;

    // 502 when service-relay.sock is not running yet.
    let upgrade_req = concat!(
        "GET /agents HTTP/1.1\r\n",
        "Host: localhost\r\n",
        "X-Forwarded-Host: box.ts.net\r\n",
        "Origin: https://box.ts.net\r\n",
        "Tailscale-User-Login: owner@example\r\n",
        "Tailscale-User-Name: Thanos\r\n",
        "Upgrade: websocket\r\n",
        "Connection: Upgrade\r\n",
        "Sec-WebSocket-Version: 13\r\n",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n",
        "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n",
    );
    assert_eq!(
        parse_http(&send_raw(&h.http_sock, upgrade_req.as_bytes()).await).0,
        502
    );

    // Wrong origin -> 403.
    let bad_origin = upgrade_req.replace("Origin: https://box.ts.net", "Origin: https://evil.test");
    assert_eq!(
        parse_http(&send_raw(&h.http_sock, bad_origin.as_bytes()).await).0,
        403
    );

    // Start fake Romacs service-relay.sock.
    let svc_listener = UnixListener::bind(&h.service_sock).unwrap();
    let (seen_tx, seen_rx) = oneshot::channel::<Vec<String>>();
    tokio::spawn(async move {
        let (stream, _) = svc_listener.accept().await.unwrap();
        let (read, mut write) = stream.into_split();
        let mut lines = BufReader::new(read).lines();
        let mut got = Vec::new();
        while let Ok(Some(line)) = lines.next_line().await {
            got.push(line.clone());
            if got.len() == 2 {
                let big = json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"rows": vec!["session-row-repeated-payload"; 1500]}
                })
                .to_string();
                write.write_all(format!("{big}\n").as_bytes()).await.unwrap();
                break;
            }
        }
        let _ = seen_tx.send(got);
    });

    let mut client = UnixStream::connect(&h.http_sock).await.unwrap();
    client.write_all(upgrade_req.as_bytes()).await.unwrap();

    // Read HTTP 101 head.
    let mut buf = BytesMut::new();
    let head_end = loop {
        client.read_buf(&mut buf).await.unwrap();
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf.split_to(head_end)).into_owned();
    assert!(head.starts_with("HTTP/1.1 101 "));
    assert!(head.contains("sec-websocket-extensions: permessage-deflate"));
    assert!(head.contains("sec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo="));

    // Send a forged agents/transport (must be dropped) + real agents/hello.
    let forged = r#"{"jsonrpc":"2.0","method":"agents/transport","params":{"login":"evil"}}"#;
    let hello = r#"{"jsonrpc":"2.0","id":1,"method":"agents/hello","params":{}}"#;
    client.write_all(&client_ws_frame(0x80 | OP_TEXT, forged.as_bytes())).await.unwrap();
    client.write_all(&client_ws_frame(0x80 | OP_TEXT, hello.as_bytes())).await.unwrap();
    client.write_all(&client_ws_frame(0x80 | OP_PING, b"alive")).await.unwrap();

    // Read compressed response + pong from server.
    let mut decoder = MessageDecoder::new(true, MESSAGE_LIMIT);
    let mut got_text = None;
    let mut got_pong = false;
    while got_text.is_none() || !got_pong {
        if let Some(frame) = take_frame(&mut buf, false, FRAME_LIMIT).unwrap() {
            let compressed_len = frame.payload.len();
            if let Some(msg) = decoder.push_frame(frame).unwrap() {
                match msg {
                    WsMessage::Text(text) => {
                        assert!(compressed_len < text.len() / 20);
                        got_text = Some(text);
                    }
                    WsMessage::Pong(p) => {
                        assert_eq!(p, b"alive");
                        got_pong = true;
                    }
                    _ => {}
                }
            }
        } else {
            let n = client.read_buf(&mut buf).await.unwrap();
            assert!(n > 0, "unexpected EOF before receiving reply and pong");
        }
    }

    let seen = seen_rx.await.unwrap();
    assert_eq!(seen.len(), 2);
    let first: Value = serde_json::from_str(&seen[0]).unwrap();
    assert_eq!(first["method"], "agents/transport");
    assert_eq!(first["params"]["login"], "owner@example");
    assert_eq!(first["params"]["peer"], "Thanos");
    let second: Value = serde_json::from_str(&seen[1]).unwrap();
    assert_eq!(second["method"], "agents/hello");
    assert!(got_text.unwrap().contains("session-row-repeated-payload"));
}

#[tokio::test]
async fn agents_websocket_sends_keepalive_ping_and_drops_silent_peer() {
    let dir = TempDir::new("keepalive");
    let h = TestHarness::start_with_ping(
        dir.path.clone(),
        OwnerResolver::fixed("owner@example"),
        UploadLimits::default(),
        Duration::from_millis(60),
        Duration::from_millis(80),
    )
    .await;

    let svc_listener = UnixListener::bind(&h.service_sock).unwrap();
    tokio::spawn(async move {
        let (_stream, _) = svc_listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(5)).await;
    });

    let req = concat!(
        "GET /agents HTTP/1.1\r\n",
        "Host: box.ts.net\r\n",
        "Tailscale-User-Login: owner@example\r\n",
        "Upgrade: websocket\r\n",
        "Connection: Upgrade\r\n",
        "Sec-WebSocket-Version: 13\r\n",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    let mut client = UnixStream::connect(&h.http_sock).await.unwrap();
    client.write_all(req.as_bytes()).await.unwrap();

    let mut buf = BytesMut::new();
    loop {
        client.read_buf(&mut buf).await.unwrap();
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let _ = buf.split_to(pos + 4);
            break;
        }
    }

    // Never answer the server's Ping; server must send Ping and then close the dead socket.
    let mut saw_ping = false;
    let mut decoder = MessageDecoder::new(false, MESSAGE_LIMIT);
    let closed_cleanly = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            while let Some(frame) = take_frame(&mut buf, false, FRAME_LIMIT).unwrap() {
                if let Some(WsMessage::Ping(_)) = decoder.push_frame(frame).unwrap() {
                    saw_ping = true;
                }
            }
            if client.read_buf(&mut buf).await.unwrap() == 0 {
                break;
            }
        }
    })
    .await
    .is_ok();
    assert!(saw_ping);
    assert!(closed_cleanly);
}

#[tokio::test]
async fn web_index_preloads_every_js_module() {
    let web_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("web");
    let page = std::fs::read_to_string(web_dir.join("index.html")).unwrap();
    let mut listed = Vec::new();
    for line in page.lines() {
        for needle in [
            r#"<link rel="modulepreload" href="/"#,
            r#"<script type="module" src="/"#,
        ] {
            if let Some(idx) = line.find(needle) {
                let rest = &line[idx + needle.len()..];
                if let Some(end) = rest.find('"') {
                    listed.push(rest[..end].to_owned());
                }
            }
        }
    }
    listed.sort();

    let mut actual: Vec<String> = std::fs::read_dir(&web_dir)
        .unwrap()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name.ends_with(".js").then_some(name)
        })
        .collect();
    actual.sort();
    assert_eq!(listed, actual);
}
