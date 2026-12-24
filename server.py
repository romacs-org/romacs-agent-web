"""Serve the Romacs phone client on the tailnet.

Tailscale Serve proxies https://HOST/ to this process's Unix socket.  The
client's static files come from this directory.  /agents is piped, byte for
byte, to romacs-relay, which checks the caller's tailnet login and origin and
speaks the Romacs agents protocol (romacs-agents/1) over a WebSocket.
"""
import fcntl
import gzip
import json
import os
import selectors
import socket
import socketserver
import subprocess
import sys
import threading
from functools import lru_cache
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import media
import workflows

def xdg_path(name, default):
    path = Path(os.getenv(name) or ".")
    return path if path.is_absolute() else Path(default)


ROOT = Path(__file__).resolve().parent
RUNTIME = xdg_path("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
CACHE = xdg_path("XDG_CACHE_HOME", Path.home() / ".cache")
RELAY = RUNTIME / "romacs/relay/http.sock"
UPLOAD_DIR = CACHE / "romacs-tailnet/uploads"
WEB = ROOT / "web"
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
    ".frag": "text/plain; charset=utf-8",
}
COMPRESSIBLE = TYPES.keys() - {".png", ".woff2"}

detect_image_type = media.detect_image_type
resolve_image_file = media.resolve_image_file
read_exact = media.read_exact


def static_file(request_path, web_root=WEB):
    """Resolve a request path to (file, mime) inside web_root, or None."""
    rel = request_path.split("?", 1)[0].lstrip("/") or "index.html"
    file = (web_root / rel).resolve()
    if file.parent != web_root.resolve() or file.suffix not in TYPES or not file.is_file():
        return None
    return file, TYPES[file.suffix]


@lru_cache(maxsize=128)
def gzipped(file, version):
    """FILE's bytes compressed, kept until its VERSION changes."""
    return gzip.compress(file.read_bytes())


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
    timeout = 30  # Bound stalled reads and writes. The bridge selects before reading.

    def log_message(self, *_):
        pass

    def is_owner(self):
        owner = self.server.resolve_owner()
        return bool(owner) and self.headers.get("Tailscale-User-Login") == owner

    def do_GET(self):
        if self.path == "/agents":
            return self.pipe()
        return self.handle_read(head_only=False)

    def do_HEAD(self):
        return self.handle_read(head_only=True)

    def handle_read(self, head_only=False):
        if not self.is_owner():
            return self.reply(403, b"Forbidden\n", "text/plain", head_only=head_only)
        parsed = urlsplit(self.path)
        if parsed.path == "/workflows" and not head_only:
            session = parse_qs(parsed.query).get("id", [""])[0]
            try:
                runs = workflows.snapshot(self.server.sessions, session)
            except ValueError:
                return self.reply_json(400, {"error": "Invalid session or manifest"})
            except (OSError, KeyError, TypeError):
                return self.reply_json(503, {"error": "Workflow data unavailable"})
            return self.reply_json(200, runs)
        if parsed.path in ("/image", "/media"):
            return self.serve_media(parsed.query, image=parsed.path == "/image", head_only=head_only)
        found = static_file(self.path)
        if found is None:
            return self.reply(404, b"Not found\n", "text/plain", head_only=head_only)
        self.serve_static(*found, head_only=head_only)

    def serve_static(self, file, mime, *, head_only):
        """Send FILE, or 304 when the client's copy is current."""
        stat = file.stat()
        version = f"{stat.st_mtime_ns:x}-{stat.st_size:x}"
        headers = {}
        compress = False
        if file.suffix in COMPRESSIBLE:
            headers["Vary"] = "Accept-Encoding"
            compress = "gzip" in self.headers.get("Accept-Encoding", "")
        headers["ETag"] = f'"{version}-gz"' if compress else f'"{version}"'
        held = self.headers.get("If-None-Match", "").split(",")
        if headers["ETag"] in (tag.strip().removeprefix("W/") for tag in held):
            return self.send_head(304, mime, None, headers=headers)
        if compress:
            headers["Content-Encoding"] = "gzip"
        body = gzipped(file, version) if compress else file.read_bytes()
        self.reply(200, body, mime, headers=headers, head_only=head_only)

    def drain_remaining(self, remaining):
        if 0 < remaining <= 65536:
            read_exact(self.rfile, remaining)
        elif remaining > 65536:
            self.close_connection = True

    def drain_small_body(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.close_connection = True
            return
        self.drain_remaining(length)

    def do_POST(self):
        if not self.is_owner():
            self.drain_small_body()
            return self.reply(403, b"Forbidden\n", "text/plain")
        if urlsplit(self.path).path != "/upload":
            self.drain_small_body()
            return self.reply(404, b"Not found\n", "text/plain")
        return self.handle_upload()

    def serve_media(self, query, *, image, head_only):
        raw_path = (parse_qs(query).get("path") or [""])[0]
        opened = media.open_media_file(raw_path, image=image)
        if opened is None:
            return self.reply(404, b"Not found\n", "text/plain", head_only=head_only)
        fh, media_type, total_size = opened
        with fh:
            try:
                byte_range = media.parse_range_headers(self.headers.get_all("Range"), total_size)
            except media.RangeNotSatisfiableError:
                return self.reply(
                    416,
                    b"Range not satisfiable\n",
                    "text/plain",
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Range": f"bytes */{total_size}",
                    },
                    head_only=head_only,
                )
            extra = {"Accept-Ranges": "bytes"}
            if byte_range is None:
                code, start, length = 200, 0, total_size
            else:
                code, start, length = 206, byte_range.start, byte_range.length
                extra["Content-Range"] = byte_range.content_range
            self.send_head(code, media_type.mime, length, cache="private, max-age=3600", headers=extra)
            if not head_only and not media.stream_file_range(fh, self.wfile, start, length):
                self.close_connection = True

    def handle_upload(self):
        try:
            length = media.parse_content_length(self.headers)
        except media.UploadError as err:
            self.drain_small_body()
            self.close_connection = True
            return self.reply_json(400, {"error": str(err)})
        limits = self.server.upload_limits
        content_type = self.headers.get("Content-Type", "")
        try:
            saved, media_type = media.save_upload_stream(
                self.rfile,
                length,
                upload_dir=self.server.upload_dir,
                content_type=content_type,
                limits=limits,
            )
        except media.UploadTooLargeError as err:
            self.drain_remaining(length - err.bytes_read)
            self.close_connection = True
            return self.reply_json(413, {"error": str(err)})
        except media.UploadError as err:
            self.drain_remaining(length - err.bytes_read)
            self.close_connection = True
            return self.reply_json(400, {"error": str(err)})
        except OSError:
            self.close_connection = True
            return self.reply_json(500, {"error": "Could not save upload"})
        path = str(saved)
        self.reply_json(200, {"path": path, "url": media.upload_url(path, media_type)})

    def reply_json(self, code, payload):
        self.reply(code, json.dumps(payload).encode("utf-8"), "application/json; charset=utf-8")

    def send_head(self, code, mime, length, cache="no-cache", headers=None):
        self.send_response(code)
        if code >= 400:
            self.send_header("Connection", "close")
        self.send_header("Content-Type", mime)
        if length is not None:
            self.send_header("Content-Length", str(length))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        if headers:
            for key, value in headers.items():
                self.send_header(key, value)
        self.end_headers()

    def reply(self, code, body, mime, cache="no-cache", headers=None, head_only=False):
        self.send_head(code, mime, len(body), cache=cache, headers=headers)
        if not head_only:
            self.wfile.write(body)
        if code >= 400:
            shutdown_write(self.connection)

    def pipe(self):
        """Hand the WebSocket upgrade to the relay and bridge until closed."""
        relay = socket.socket(socket.AF_UNIX)
        relay.settimeout(10)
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
    sessions = xdg_path("XDG_STATE_HOME", Path.home() / ".local/state") / "romacs/agents"
    relay_path = RELAY
    upload_dir = UPLOAD_DIR
    upload_limits = media.DEFAULT_UPLOAD_LIMITS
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
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.with_name(path.name + ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.is_socket():
            with socket.socket(socket.AF_UNIX) as probe:
                probe.settimeout(1)
                try:
                    probe.connect(str(path))
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise RuntimeError(f"Already listening on {path}")
        with Server(str(path), Handler) as server:
            path.chmod(0o600)
            server.serve_forever()


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else RUNTIME / "romacs-tailnet/http.sock")
