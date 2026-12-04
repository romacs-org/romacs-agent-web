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
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUNTIME = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
RELAY = RUNTIME / "romacs/relay/http.sock"
WEB = ROOT / "web"
TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


def static_file(request_path, web_root=WEB):
    """Resolve a request path to (file, mime) inside web_root, or None."""
    rel = request_path.split("?", 1)[0].lstrip("/") or "index.html"
    file = (web_root / rel).resolve()
    if file.parent != web_root.resolve() or file.suffix not in TYPES or not file.is_file():
        return None
    return file, TYPES[file.suffix]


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

    def do_GET(self):
        if self.path == "/agents":
            return self.pipe()
        if self.headers.get("Tailscale-User-Login") != self.server.owner:
            return self.reply(403, b"Forbidden\n", "text/plain")
        found = static_file(self.path)
        if found is None:
            return self.reply(404, b"Not found\n", "text/plain")
        file, mime = found
        self.reply(200, file.read_bytes(), mime)

    def reply(self, code, body, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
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


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True
    relay_path = RELAY


def tailnet_owner():
    status = json.loads(subprocess.check_output(["tailscale", "status", "--json"], timeout=5))
    return status["User"][str(status["Self"]["UserID"])]["LoginName"]


def main(path):
    path.unlink(missing_ok=True)
    with Server(str(path), Handler) as server:
        path.chmod(0o600)
        server.owner = tailnet_owner()
        server.serve_forever()


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else RUNTIME / "romacs-tailnet/http.sock")
