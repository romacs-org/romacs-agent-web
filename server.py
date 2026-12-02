"""Serve the Romacs phone client on the tailnet.

Tailscale Serve proxies https://HOST/ to this process's Unix socket.  The
client's static files come from this directory.  /agents is piped, byte for
byte, to romacs-relay, which checks the caller's tailnet login and origin and
speaks the Romacs agents protocol (romacs-agents/1) over a WebSocket.
"""
import json
import os
import socket
import socketserver
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RUNTIME = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
RELAY = RUNTIME / "romacs/relay/http.sock"
WEB = ROOT / "web"
TYPES = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".webmanifest": "application/manifest+json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png",
}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        if self.path == "/agents":
            return self.pipe()
        if self.headers.get("Tailscale-User-Login") != self.server.owner:
            return self.reply(403, b"Forbidden\n", "text/plain")
        path = self.path.split("?")[0]
        file = (WEB / (path.lstrip("/") or "index.html")).resolve()
        if file.parent != WEB or file.suffix not in TYPES or not file.is_file():
            return self.reply(404, b"Not found\n", "text/plain")
        self.reply(200, file.read_bytes(), TYPES[file.suffix])

    def reply(self, code, body, mime):
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def pipe(self):
        """Hand the WebSocket upgrade to the relay and copy both ways until either side ends."""
        relay = socket.socket(socket.AF_UNIX)
        try:
            relay.connect(str(RELAY))
        except OSError:
            relay.close()
            return self.reply(502, b"romacs-relay is not running\n", "text/plain")
        head = self.requestline + "\r\n" + "".join(f"{k}: {v}\r\n" for k, v in self.headers.items()) + "\r\n"
        relay.sendall(head.encode("latin-1"))
        self.close_connection = True

        def upstream():
            try:
                while chunk := self.rfile.read1(65536):
                    relay.sendall(chunk)
            except OSError:
                pass
            finally:
                relay.shutdown(socket.SHUT_WR)

        threading.Thread(target=upstream, daemon=True).start()
        try:
            while chunk := relay.recv(65536):
                self.connection.sendall(chunk)
        except OSError:
            pass
        finally:
            relay.close()


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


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
