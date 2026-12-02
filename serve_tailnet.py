"""Owner-only HTTPS ingress via the root Tailscale daemon's Unix connection."""
import json
import os
import re
import secrets
import socket
import socketserver
import struct
import subprocess
import threading
from pathlib import Path

from server import Handler


class TailnetServer(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True

    def verify_request(self, request, client_address):
        credentials = request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        _, uid, _ = struct.unpack("=iII", credentials)
        return uid == 0


def main():
    status = json.loads(subprocess.check_output(
        ["/usr/bin/tailscale", "status", "--json"], timeout=5, stderr=subprocess.DEVNULL
    ))
    node = status["Self"]
    owner = status["User"][str(node["UserID"])]["LoginName"]
    host = node["DNSName"].rstrip(".")
    if (status["BackendState"] != "Running" or node.get("Tags")
        or not re.fullmatch(r"[a-z0-9.-]+\.ts\.net", host)
        or not owner or not owner.isascii()):
        raise RuntimeError("Cannot establish the owner identity")
    directory = Path(os.environ["RUNTIME_DIRECTORY"])
    if directory.stat().st_mode & 0o077:
        raise RuntimeError("Private socket directory required")
    path = directory / "http.sock"
    path.unlink(missing_ok=True)
    with TailnetServer(str(path), Handler) as service:
        path.chmod(0o600)
        service.host = host
        service.origin = "https://" + host
        service.tailnet_owner = owner
        service.csrf = secrets.token_urlsafe(32)
        service.lock = threading.Lock()
        service.requests = set()
        service.serve_forever()


if __name__ == "__main__":
    main()
