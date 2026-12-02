import http.client
import json
import threading
import unittest
from unittest.mock import patch

import native
import server

SID = "11111111-1111-1111-1111-111111111111"


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.server = server.make_server("fixture", 0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path, data):
        port = self.server.server_port
        connection = http.client.HTTPConnection("127.0.0.1", port)
        connection.request("POST", path, json.dumps(data), {
            "Authorization": self.server.auth.decode(),
            "Origin": f"http://127.0.0.1:{port}",
            "Content-Type": "application/json",
            "X-Romacs-CSRF": self.server.csrf,
        })
        response = connection.getresponse()
        result = response.status, response.read()
        connection.close()
        return result

    def test_retry_and_unavailable_stop(self):
        data = {"id": SID, "requestId": SID, "message": "Fixture"}
        with patch("native.rpc", side_effect=TimeoutError) as rpc:
            self.assertEqual(self.post("/send", data)[0], 503)
            self.assertEqual(self.post("/send", data)[0], 409)
            self.assertEqual(self.post("/interrupt", {"id": SID,"confirmed": True})[0], 404)
            self.assertEqual(rpc.call_count, 1)
            self.assertIn(native.SENDABLE, rpc.call_args.args[0])

    def test_rejected_state(self):
        with patch("native.rpc", return_value=None):
            self.assertEqual(self.post("/send", {
                "id": SID, "requestId": SID, "message": "Fixture"
            })[0], 409)

    def test_create_uses_fixed_native_call_once(self):
        with patch("native.rpc", return_value=SID) as rpc:
            status, body = self.post("/new", {"requestId": SID})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body), {"id": SID})
            self.assertEqual(self.post("/new", {"requestId": SID})[0], 409)
            self.assertEqual(self.post("/new", {"requestId": SID, "cwd": "/tmp"})[0], 400)
            rpc.assert_called_once_with(
                '(romacs-agent-id (romacs-agent-start (expand-file-name "~")))'
            )

    def test_invalid_native_create_result_is_unconfirmed(self):
        with patch("native.rpc", return_value=None):
            self.assertEqual(self.post("/new", {"requestId": SID})[0], 503)

    def test_redaction_precedes_display_cut(self):
        detail = {"events": [["delta", 1, "x"*3970 + " password=" + "a"*500]]}
        with patch("native.detail", return_value=detail):
            status, body = self.post("/detail", {"id": SID})
            self.assertEqual(status, 200)
            self.assertIn(b"[redacted]", body)
            self.assertNotIn(b"aaaa", body)

    def test_static_assets_and_install_manifest(self):
        port = self.server.server_port
        for path, (_, mime) in server.ASSETS.items():
            connection = http.client.HTTPConnection("127.0.0.1", port)
            connection.request("GET", path, headers={"Authorization": self.server.auth.decode()})
            response = connection.getresponse()
            body = response.read()
            connection.close()
            self.assertEqual((path, response.status, response.getheader("Content-Type")), (path, 200, mime))
            self.assertTrue(body)
        manifest = json.loads((server.ROOT / "manifest.webmanifest").read_text())
        for icon in manifest["icons"]:
            self.assertIn(icon["src"], server.ASSETS)


if __name__ == "__main__":
    unittest.main()
