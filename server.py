"""Serve the Romacs phone client on the tailnet.

Tailscale Serve proxies https://HOST/ to this process's Unix socket.  The
client's static files come from this directory.  /agents is piped, byte for
byte, to romacs-relay, which checks the caller's tailnet login and origin and
speaks the Romacs agents protocol (romacs-agents/1) over a WebSocket.
"""
import json
import os
import selectors
import socket
import socketserver
import subprocess
import sys
import threading
import uuid
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

import workflows

ROOT = Path(__file__).resolve().parent
RUNTIME = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
CACHE = Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
RELAY = RUNTIME / "romacs/relay/http.sock"
UPLOAD_DIR = CACHE / "romacs-tailnet/uploads"
WEB = ROOT / "web"
MAX_UPLOAD_BYTES = 20 * 1024 * 1024
FORBIDDEN_PREFIXES = ("/proc", "/sys", "/dev")
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}
IMAGE_TYPES = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}


def static_file(request_path, web_root=WEB):
    """Resolve a request path to (file, mime) inside web_root, or None."""
    rel = request_path.split("?", 1)[0].lstrip("/") or "index.html"
    file = (web_root / rel).resolve()
    if file.parent != web_root.resolve() or file.suffix not in TYPES or not file.is_file():
        return None
    return file, TYPES[file.suffix]


def detect_image_type(head):
    """Identify (ext, mime) from image header magic bytes, or None."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg", "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif", "image/gif"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp", "image/webp"
    return None


def resolve_image_file(raw_path):
    """Validate an absolute local path as a readable image file, or None."""
    if not raw_path or not raw_path.startswith("/"):
        return None
    try:
        file = Path(raw_path).resolve(strict=True)
    except OSError:
        return None
    text = str(file)
    if any(text == p or text.startswith(p + "/") for p in FORBIDDEN_PREFIXES):
        return None
    if file.suffix.lower() not in IMAGE_TYPES or not file.is_file():
        return None
    try:
        with file.open("rb") as fh:
            detected = detect_image_type(fh.read(16))
    except OSError:
        return None
    return (file, detected[1]) if detected else None


def save_upload(data, upload_dir=UPLOAD_DIR):
    """Validate and save uploaded image bytes to upload_dir with 0600 mode."""
    if not data:
        raise ValueError("Empty upload")
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValueError("Image exceeds 20 MiB limit")
    detected = detect_image_type(data[:16])
    if detected is None:
        raise ValueError("Unsupported image format (use PNG, JPEG, GIF, or WebP)")
    ext, _mime = detected
    upload_dir.mkdir(parents=True, exist_ok=True)
    try:
        upload_dir.chmod(0o700)
    except OSError:
        pass
    dest = (upload_dir / f"{uuid.uuid4().hex}{ext}").resolve()
    fd = os.open(str(dest), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
    except BaseException:
        dest.unlink(missing_ok=True)
        raise
    return dest


def read_exact(stream, length):
    """Read exactly length bytes from an unbuffered stream, or None on EOF."""
    chunks = []
    remaining = length
    while remaining > 0:
        chunk = stream.read(min(65536, remaining))
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def shutdown_write(sock):
    try:
        sock.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def bridge(client, relay):
    """Copy bytes both ways until both halves close or either errors."""
    peers = {client: relay, relay: client}
    with selectors.DefaultSelector() as sel:
        sel.register(client, selectors.EVENT_READ)
        sel.register(relay, selectors.EVENT_READ)
        while sel.get_map():
            for key, _ in sel.select():
                src = key.fileobj
                dst = peers[src]
                try:
                    chunk = src.recv(65536)
                except OSError:
                    return
                if not chunk:
                    sel.unregister(src)
                    shutdown_write(dst)
                    continue
                try:
                    dst.sendall(chunk)
                except OSError:
                    return


class Handler(BaseHTTPRequestHandler):
    # Unbuffered rfile leaves any pipelined WebSocket bytes on self.connection.
    rbufsize = 0

    def log_message(self, *_):
        pass

    def is_owner(self):
        owner = self.server.resolve_owner()
        return bool(owner) and self.headers.get("Tailscale-User-Login") == owner

    def do_GET(self):
        if self.path == "/agents":
            return self.pipe()
        if not self.is_owner():
            return self.reply(403, b"Forbidden\n", "text/plain")
        parsed = urlsplit(self.path)
        if parsed.path == "/workflows":
            session = parse_qs(parsed.query).get("id", [""])[0]
            try:
                runs = workflows.snapshot(self.server.sessions, session)
            except ValueError:
                return self.reply_json(400, {"error": "Invalid session or manifest"})
            except (OSError, KeyError, TypeError):
                return self.reply_json(503, {"error": "Workflow data unavailable"})
            return self.reply_json(200, runs)
        if parsed.path == "/image":
            return self.serve_image(parsed.query)
        found = static_file(self.path)
        if found is None:
            return self.reply(404, b"Not found\n", "text/plain")
        file, mime = found
        self.reply(200, file.read_bytes(), mime)

    def drain_small_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return
        if 0 < length <= 65536:
            read_exact(self.rfile, length)

    def do_POST(self):
        if not self.is_owner():
            self.drain_small_body()
            return self.reply(403, b"Forbidden\n", "text/plain")
        if urlsplit(self.path).path != "/upload":
            self.drain_small_body()
            return self.reply(404, b"Not found\n", "text/plain")
        return self.handle_upload()

    def serve_image(self, query):
        raw_path = (parse_qs(query).get("path") or [""])[0]
        found = resolve_image_file(raw_path)
        if found is None:
            return self.reply(404, b"Not found\n", "text/plain")
        file, mime = found
        try:
            body = file.read_bytes()
        except OSError:
            return self.reply(404, b"Not found\n", "text/plain")
        self.reply(200, body, mime, cache="private, max-age=3600")

    def handle_upload(self):
        try:
            length = int(self.headers.get("Content-Length", ""))
        except ValueError:
            return self.reply_json(400, {"error": "Missing or invalid Content-Length"})
        if length <= 0:
            return self.reply_json(400, {"error": "Empty upload"})
        if length > MAX_UPLOAD_BYTES:
            return self.reply_json(413, {"error": "Image exceeds 20 MiB limit"})
        data = read_exact(self.rfile, length)
        if data is None:
            return self.reply_json(400, {"error": "Incomplete upload"})
        try:
            saved = save_upload(data, self.server.upload_dir)
        except ValueError as err:
            return self.reply_json(400, {"error": str(err)})
        except OSError as err:
            return self.reply_json(500, {"error": f"Could not save upload: {err}"})
        path = str(saved)
        self.reply_json(200, {"path": path, "url": f"/image?path={quote(path, safe='/')}"})

    def reply_json(self, code, payload):
        self.reply(code, json.dumps(payload).encode("utf-8"), "application/json; charset=utf-8")

    def reply(self, code, body, mime, cache="no-cache"):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def pipe(self):
        """Hand the WebSocket upgrade to the relay and bridge until closed."""
        relay = socket.socket(socket.AF_UNIX)
        try:
            relay.connect(str(self.server.relay_path))
        except OSError:
            relay.close()
            return self.reply(502, b"romacs-relay is not running\n", "text/plain")
        self.close_connection = True
        head = self.requestline + "\r\n" + "".join(f"{k}: {v}\r\n" for k, v in self.headers.items()) + "\r\n"
        try:
            relay.sendall(head.encode("latin-1"))
            bridge(self.connection, relay)
        except OSError:
            pass
        finally:
            relay.close()


def parse_tailnet_owner(status):
    """Extract the tailnet owner's LoginName from `tailscale status --json`."""
    if not isinstance(status, dict):
        return None
    self_info = status.get("Self")
    users = status.get("User")
    if not isinstance(self_info, dict) or not isinstance(users, dict):
        return None
    user = users.get(str(self_info.get("UserID")))
    if not isinstance(user, dict):
        return None
    login = user.get("LoginName")
    return login if isinstance(login, str) and login else None


def tailnet_owner():
    try:
        raw = subprocess.check_output(["tailscale", "status", "--json"], timeout=5)
        return parse_tailnet_owner(json.loads(raw))
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


class Server(socketserver.ThreadingUnixStreamServer):
    request_queue_size = 64  # Parallel module fetches arrive together over Tailscale.
    daemon_threads = True
    sessions = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "romacs/agents"
    relay_path = RELAY
    upload_dir = UPLOAD_DIR
    owner = None
    owner_lookup = staticmethod(tailnet_owner)

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._owner_lock = threading.Lock()

    def resolve_owner(self):
        if self.owner is not None:
            return self.owner
        with self._owner_lock:
            if self.owner is None:
                self.owner = self.owner_lookup()
            return self.owner


def main(path):
    path.unlink(missing_ok=True)
    with Server(str(path), Handler) as server:
        path.chmod(0o600)
        server.serve_forever()


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else RUNTIME / "romacs-tailnet/http.sock")
