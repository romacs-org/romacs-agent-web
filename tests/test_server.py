import socket
import tempfile
import threading
import unittest
from pathlib import Path

import server


def send_http(sock_path, raw_request):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(3)
        sock.connect(str(sock_path))
        sock.sendall(raw_request)
        chunks = []
        while chunk := sock.recv(65536):
            chunks.append(chunk)
        return b"".join(chunks)


class StaticFileTest(unittest.TestCase):
    def test_resolves_default_and_known_assets(self):
        file, mime = server.static_file("/")
        self.assertEqual(file.name, "index.html")
        self.assertEqual(mime, "text/html; charset=utf-8")

        file, mime = server.static_file("/list.js?v=1")
        self.assertEqual(file.name, "list.js")
        self.assertEqual(mime, "text/javascript; charset=utf-8")

    def test_rejects_traversal_and_unknown_extensions(self):
        self.assertIsNone(server.static_file("/../server.py"))
        self.assertIsNone(server.static_file("/missing.js"))


class ServerIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.http_sock = root / "http.sock"
        self.relay_sock = root / "relay.sock"
        self.srv = server.Server(str(self.http_sock), server.Handler)
        self.srv.owner = "owner@example"
        self.srv.relay_path = self.relay_sock
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def test_owner_check_and_static_serving(self):
        forbidden = send_http(self.http_sock, b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        self.assertTrue(forbidden.startswith(b"HTTP/1.0 403 "))

        ok = send_http(
            self.http_sock,
            b"GET /list.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n",
        )
        self.assertTrue(ok.startswith(b"HTTP/1.0 200 "))
        self.assertIn(b"export function buildListView", ok)

    def test_502_when_relay_missing(self):
        resp = send_http(self.http_sock, b"GET /agents HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        self.assertTrue(resp.startswith(b"HTTP/1.0 502 "))

    def test_pipes_upgrade_and_pipelined_frames_cleanly(self):
        received = []
        relay_ready = threading.Event()
        relay_done = threading.Event()

        def fake_relay():
            with socket.socket(socket.AF_UNIX) as listener:
                listener.bind(str(self.relay_sock))
                listener.listen(1)
                relay_ready.set()
                conn, _ = listener.accept()
                with conn:
                    data = b""
                    while b"PING" not in data:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        data += chunk
                    received.append(data)
                    conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\n\r\nPONG")
                    conn.shutdown(socket.SHUT_WR)
            relay_done.set()

        t = threading.Thread(target=fake_relay, daemon=True)
        t.start()
        relay_ready.wait(timeout=2)

        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(3)
            client.connect(str(self.http_sock))
            # Send upgrade header and pipelined frame bytes in one write.
            client.sendall(b"GET /agents HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\nPING")
            reply = b""
            while chunk := client.recv(4096):
                reply += chunk
            self.assertEqual(reply, b"HTTP/1.1 101 Switching Protocols\r\n\r\nPONG")
        relay_done.wait(timeout=2)
        t.join(timeout=2)
        self.assertTrue(received and b"PING" in received[0])


if __name__ == "__main__":
    unittest.main()
