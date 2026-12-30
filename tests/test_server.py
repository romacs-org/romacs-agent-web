import gzip
import json
import os
import re
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote

import deflate
import server

server_static_file = server.static_file

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 16
JPG_BYTES = b"\xff\xd8\xff\xe0" + b"\x00" * 12
WEBP_BYTES = b"RIFF\x10\x00\x00\x00WEBPVP8 "


def send_http(sock_path, raw_request):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(3)
        sock.connect(str(sock_path))
        sock.sendall(raw_request)
        chunks = []
        while chunk := sock.recv(65536):
            chunks.append(chunk)
        return b"".join(chunks)


def parse_response(raw):
    head, _, body = raw.partition(b"\r\n\r\n")
    status = int(head.split(b"\r\n", 1)[0].split()[1])
    return status, head, body


class StaticFileTest(unittest.TestCase):
    def test_resolves_default_and_known_assets(self):
        file, mime = server.static_file("/")
        self.assertEqual(file.name, "index.html")
        self.assertEqual(mime, "text/html; charset=utf-8")

        file, mime = server.static_file("/list.js?v=1")
        self.assertEqual(file.name, "list.js")
        self.assertEqual(mime, "text/javascript; charset=utf-8")

    def test_page_preloads_every_module(self):
        page = (server.WEB / "index.html").read_text()
        preloaded = re.findall(r'<link rel="modulepreload" href="/([^"]+)">', page)
        scripts = re.findall(r'<script type="module" src="/([^"]+)">', page)
        self.assertEqual(sorted(preloaded + scripts), sorted(file.name for file in server.WEB.glob("*.js")))

    def test_rejects_traversal_and_unknown_extensions(self):
        self.assertIsNone(server.static_file("/../server.py"))
        self.assertIsNone(server.static_file("/missing.js"))

    def test_detects_supported_image_magic_bytes(self):
        self.assertEqual(server.detect_image_type(PNG_BYTES), (".png", "image/png"))
        self.assertEqual(server.detect_image_type(JPG_BYTES), (".jpg", "image/jpeg"))
        self.assertEqual(server.detect_image_type(WEBP_BYTES), (".webp", "image/webp"))
        self.assertEqual(server.detect_image_type(b"GIF89a1234"), (".gif", "image/gif"))
        self.assertIsNone(server.detect_image_type(b"not an image"))

    def test_resolve_image_file_rejects_non_images_and_relative_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_png = root / "fake.png"
            fake_png.write_bytes(b"secret text")
            real_png = root / "real.png"
            real_png.write_bytes(PNG_BYTES)
            txt = root / "note.txt"
            txt.write_bytes(PNG_BYTES)

            self.assertIsNone(server.resolve_image_file("relative/real.png"))
            self.assertIsNone(server.resolve_image_file(str(fake_png)))
            self.assertIsNone(server.resolve_image_file(str(txt)))
            self.assertIsNone(server.resolve_image_file("/proc/self/environ"))
            resolved = server.resolve_image_file(str(real_png))
            self.assertEqual(resolved, (real_png.resolve(), "image/png"))
            with patch.dict("os.environ", {"HOME": tmp}):
                self.assertEqual(server.resolve_image_file("~/real.png"), resolved)
                self.assertIsNone(server.resolve_image_file("~root/real.png"))

    def test_parse_tailnet_owner_handles_incomplete_boot_status(self):
        self.assertIsNone(server.parse_tailnet_owner(None))
        self.assertIsNone(server.parse_tailnet_owner({}))
        self.assertIsNone(server.parse_tailnet_owner({"Self": {"UserID": 42}, "User": None}))
        self.assertIsNone(server.parse_tailnet_owner({"Self": {"UserID": 42}, "User": {}}))
        self.assertIsNone(
            server.parse_tailnet_owner({"Self": {"UserID": 42}, "User": {"42": {"LoginName": ""}}})
        )
        self.assertEqual(
            server.parse_tailnet_owner(
                {"Self": {"UserID": 42}, "User": {"42": {"LoginName": "owner@example"}}}
            ),
            "owner@example",
        )


class ServerIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.http_sock = root / "http.sock"
        self.relay_sock = root / "relay.sock"
        self.upload_dir = root / "uploads"
        self.srv = server.Server(str(self.http_sock), server.Handler)
        self.srv.owner = "owner@example"
        self.srv.relay_path = self.relay_sock
        self.srv.upload_dir = self.upload_dir
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def test_workflow_activity(self):
        session = "00000000-0000-4000-8000-000000000001"
        root = Path(self.tmp.name)
        self.srv.sessions = root / "agents"
        folder = self.srv.sessions / session
        folder.mkdir(parents=True)
        manifest = dict(id=session, harness="claude", harnessSession=session,
                        configDir=str(root), cwd="/my/project_1/")
        (folder / "manifest.json").write_text(json.dumps(manifest))
        run = root / "projects/-my-project-1" / session / "subagents/workflows/wf_123-abc"
        run.mkdir(parents=True)
        journal = run / "journal.jsonl"
        with journal.open("w") as stream:
            for agent in ("a1", "a2"):
                print(json.dumps(dict(type="started", agentId=agent, label="check", phase="Review")), file=stream)
            print(json.dumps(dict(type="result", agentId="a1", result="private")), file=stream)
            stream.write('{"type":"res')
        tool = dict(type="tool_use", name="Read", input={"path": "private"})
        (run / "agent-a2.jsonl").write_text(json.dumps(dict(type="assistant", message=dict(content=[tool]))) + "\n")

        def get(sid=session, login="owner@example"):
            request = f"GET /workflows?id={sid} HTTP/1.0\r\nTailscale-User-Login: {login}\r\n\r\n"
            return parse_response(send_http(self.http_sock, request.encode()))

        self.assertEqual(get(login="other")[0], 403)
        self.assertEqual(get("../bad")[0], 400)
        status, _, body = get()
        self.assertEqual(status, 200)
        self.assertNotIn(b"private", body)
        group, = json.loads(body)
        self.assertEqual((group["total"], group["finished"]), (2, 1))
        worker, = group["workers"]
        self.assertEqual((worker["title"], worker["activity"]), ("check", "Read"))
        # Repeated polls must observe a new file even with the same size and timestamp.
        worker_file = run / "agent-a2.jsonl"
        replacement = run / "replacement"
        replacement.write_bytes(worker_file.read_bytes().replace(b"Read", b"Edit"))
        stamp = worker_file.stat().st_mtime_ns
        os.utime(replacement, ns=(stamp, stamp))
        replacement.replace(worker_file)
        self.assertEqual(json.loads(get()[2])[0]["workers"][0]["activity"], "Edit")
        worker_file.unlink()
        self.assertEqual(json.loads(get()[2])[0]["workers"][0]["activity"], "")
        with journal.open("a") as stream:
            stream.write('ult","agentId":"a2"}\n')
        self.assertEqual(json.loads(get()[2])[0]["workers"], [])

    def test_cold_load_can_queue_the_module_graph(self):
        # Tailscale opens a Unix connection per concurrent HTTP/2 request.
        with server.Server(str(self.http_sock.with_suffix(".burst")), server.Handler) as listener:
            pending = []
            try:
                for _ in server.WEB.glob("*.js"):
                    peer = socket.socket(socket.AF_UNIX)
                    pending.append(peer)
                    peer.setblocking(False)
                    peer.connect(listener.server_address)
            finally:
                for peer in pending:
                    peer.close()

    def test_owner_check_and_static_serving(self):
        forbidden = send_http(self.http_sock, b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        self.assertTrue(forbidden.startswith(b"HTTP/1.0 403 "))

        ok = send_http(
            self.http_sock,
            b"GET /list.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n",
        )
        self.assertTrue(ok.startswith(b"HTTP/1.0 200 "))
        self.assertIn(b"export function buildListView", ok)

    def test_static_files_compress_and_revalidate(self):
        web = Path(self.tmp.name) / "web"
        web.mkdir()
        script, image = web / "app.js", web / "icon.png"
        script.write_text("export const word = 'session';\n" * 50)
        image.write_bytes(PNG_BYTES)

        def ask(name, *headers, method="GET"):
            lines = [f"{method} /{name} HTTP/1.0", "Tailscale-User-Login: owner@example", *headers]
            status, head, body = parse_response(send_http(self.http_sock, "\r\n".join([*lines, "", ""]).encode()))
            fields = (line.split(": ", 1) for line in head.decode().split("\r\n")[1:])
            return status, {name.lower(): value for name, value in fields}, body

        with patch.object(server, "static_file", lambda path: server_static_file(path, web)):
            _, plain, body = ask("app.js")
            self.assertEqual(body, script.read_bytes())
            self.assertNotIn("content-encoding", plain)

            accept = "Accept-Encoding: gzip, br"
            _, packed, body = ask("app.js", accept)
            self.assertEqual(packed["content-encoding"], "gzip")
            self.assertEqual(gzip.decompress(body), script.read_bytes())
            self.assertEqual(packed["vary"], "Accept-Encoding")
            self.assertNotEqual(packed["etag"], plain["etag"])
            _, head, body = ask("app.js", accept, method="HEAD")
            self.assertEqual((head["content-length"], body), (packed["content-length"], b""))

            held = f"If-None-Match: W/{packed['etag']}"
            status, current, body = ask("app.js", accept, held)
            self.assertEqual((status, body, current["etag"]), (304, b"", packed["etag"]))
            script.write_text("export const word = 'changed';\n")
            status, _, body = ask("app.js", accept, held)
            self.assertEqual((status, gzip.decompress(body)), (200, script.read_bytes()))

            self.assertNotIn("content-encoding", ask("icon.png", accept)[1])
            (web / "iosevka.woff2").write_bytes(b"wOF2")
            font = ask("iosevka.woff2", accept)[1]
            self.assertEqual(font["content-type"], "font/woff2")
            self.assertNotIn("content-encoding", font)

    def test_lazy_owner_lookup_fails_closed_then_caches(self):
        responses = iter([None, "owner@example"])
        calls = 0

        def fake_lookup():
            nonlocal calls
            calls += 1
            return next(responses)

        self.srv.owner = None
        self.srv.owner_lookup = fake_lookup

        # While tailscale is not ready, even a request missing the header fails closed.
        first = send_http(self.http_sock, b"GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        self.assertTrue(first.startswith(b"HTTP/1.0 403 "))
        self.assertEqual(calls, 1)

        # Once tailscale reports the owner, authenticated requests succeed and cache the lookup.
        req = b"GET /list.js HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n"
        second = send_http(self.http_sock, req)
        third = send_http(self.http_sock, req)
        self.assertTrue(second.startswith(b"HTTP/1.0 200 "))
        self.assertTrue(third.startswith(b"HTTP/1.0 200 "))
        self.assertEqual(calls, 2)

    def test_upload_and_serve_image_roundtrip(self):
        # Unauthenticated upload is forbidden.
        req = (
            f"POST /upload HTTP/1.1\r\nHost: x\r\nContent-Length: {len(PNG_BYTES)}\r\nConnection: close\r\n\r\n"
        ).encode("latin-1") + PNG_BYTES
        status, _, _ = parse_response(send_http(self.http_sock, req))
        self.assertEqual(status, 403)

        # Authenticated non-image upload is rejected.
        bad = b"not an image"
        bad_req = (
            f"POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\n"
            f"Content-Length: {len(bad)}\r\nConnection: close\r\n\r\n"
        ).encode("latin-1") + bad
        status, _, _ = parse_response(send_http(self.http_sock, bad_req))
        self.assertEqual(status, 400)

        # Authenticated valid PNG upload succeeds and is servable via GET /image.
        ok_req = (
            f"POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\n"
            f"Content-Length: {len(PNG_BYTES)}\r\nConnection: close\r\n\r\n"
        ).encode("latin-1") + PNG_BYTES
        status, _, body = parse_response(send_http(self.http_sock, ok_req))
        self.assertEqual(status, 200)
        payload = json.loads(body)
        saved = Path(payload["path"])
        self.assertTrue(saved.is_file())
        self.assertEqual(saved.parent, self.upload_dir.resolve())
        self.assertEqual(saved.suffix, ".png")
        self.assertEqual(saved.read_bytes(), PNG_BYTES)

        get_req = (
            f"GET /image?path={quote(str(saved), safe='/')} HTTP/1.1\r\nHost: x\r\n"
            f"Tailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n"
        ).encode("latin-1")
        status, head, img_body = parse_response(send_http(self.http_sock, get_req))
        self.assertEqual(status, 200)
        self.assertIn(b"Content-Type: image/png", head)
        self.assertEqual(img_body, PNG_BYTES)

        # Non-image file cannot be fetched through /image.
        secret = Path(self.tmp.name) / "secret.png"
        secret.write_bytes(b"PRIVATE KEY")
        bad_get = (
            f"GET /image?path={quote(str(secret), safe='/')} HTTP/1.1\r\nHost: x\r\n"
            f"Tailscale-User-Login: owner@example\r\nConnection: close\r\n\r\n"
        ).encode("latin-1")
        status, _, _ = parse_response(send_http(self.http_sock, bad_get))
        self.assertEqual(status, 404)

    def test_a_release_is_kept_for_good_and_the_page_names_it(self):
        def get(path, extra=""):
            request = f"GET {path} HTTP/1.1\r\nTailscale-User-Login: owner@example\r\n{extra}\r\n"
            return parse_response(send_http(self.http_sock, request.encode()))

        _, head, page = get("/")
        self.assertIn(b"Cache-Control: no-cache", head)
        release = server.current_release()
        self.assertIn(f'src="/v/{release}/app.js"'.encode(), page)
        self.assertNotRegex(page, rb'(href|src)="/[\w.-]+\.(js|css|woff2)"')
        _, head, body = get(f"/v/{release}/app.js")
        self.assertIn(b"immutable", head)
        self.assertEqual(body, (server.WEB / "app.js").read_bytes())
        # A name from before a change gets the file, not for keeps.
        status, head, _ = get("/v/0123456789ab/app.js")
        self.assertEqual(status, 200)
        self.assertIn(b"Cache-Control: no-cache", head)
        self.assertEqual(get(f"/v/{release}/../server.py")[0], 404)
        with patch.object(server, "current_release", return_value="feedfeedfeed"):
            _, head, page = get("/", f'If-None-Match: "{release}"\r\n')
            self.assertIn(b"/v/feedfeedfeed/app.js", page)

    def test_502_when_relay_missing(self):
        resp = send_http(self.http_sock, b"GET /agents HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
        self.assertTrue(resp.startswith(b"HTTP/1.0 502 "))

    def test_compresses_for_a_browser_that_offers_and_not_for_the_relay(self):
        text, asked = b'{"rows":[]}' * 9000, []

        def fake_relay(listener):
            conn, _ = listener.accept()
            with conn:
                head, rest = server.read_head(conn)
                asked.append(head)
                conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n")
                conn.sendall(deflate.frame(0x81, text))
                while len(rest) < 11:
                    rest += conn.recv(4096)
                asked.append(rest)

        with socket.socket(socket.AF_UNIX) as listener, socket.socket(socket.AF_UNIX) as client:
            listener.bind(str(self.relay_sock))
            listener.listen(1)
            relay = threading.Thread(target=fake_relay, args=(listener,), daemon=True)
            relay.start()
            client.settimeout(3)
            client.connect(str(self.http_sock))
            client.sendall(b"GET /agents HTTP/1.1\r\nUpgrade: websocket\r\n"
                           b"Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n\r\n")
            head, frames = server.read_head(client)
            self.assertIn(b"\r\nSec-WebSocket-Extensions: permessage-deflate\r\n", head)
            frames = bytearray(frames)
            while (taken := deflate.take_frame(frames)) is None:
                frames += client.recv(65536)
            self.assertLess(len(taken[1]), len(text) // 50)
            client.sendall(deflate.frame(0x81, b"hello", mask=True))
            relay.join(timeout=3)
        self.assertNotIn(b"Extensions", asked[0])
        self.assertEqual(asked[1], deflate.frame(0x81, b"hello", mask=True))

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


class StartupTest(unittest.TestCase):
    def test_refuses_to_replace_a_file_or_live_socket(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "http.sock"
            path.write_text("keep")
            with self.assertRaises(OSError):
                server.main(path)
            self.assertEqual(path.read_text(), "keep")
            path.unlink()
            with server.Server(str(path), server.Handler):
                inode = path.stat().st_ino
                with self.assertRaises(RuntimeError):
                    server.main(path)
                self.assertEqual(inode, path.stat().st_ino)


if __name__ == "__main__":
    unittest.main()
