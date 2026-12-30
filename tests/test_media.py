import json
import os
import socket
import stat
import tempfile
import threading
import unittest
from email.message import Message
from pathlib import Path
from urllib.parse import quote

import media
import server

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 24
WEBP_BYTES = b"RIFF\x18\x00\x00\x00WEBPVP8 " + b"\x00" * 16
WAV_BYTES = b"RIFF\x24\x00\x00\x00WAVEfmt " + b"\x00" * 28
MP3_ID3_BYTES = b"ID3\x04\x00\x00\x00\x00\x00\x00" + b"\xff\xfb\x90\x00" + b"\x00" * 24
MP3_RAW_BYTES = b"\xff\xfb\x90\x00" + b"\x00" * 28
OGG_OPUS_BYTES = b"OggS\x00\x02" + b"\x00" * 20 + b"\x01\x08OpusHead" + b"\x00" * 12
OGG_THEORA_BYTES = b"OggS\x00\x02" + b"\x00" * 20 + b"\x01\x07\x80theora" + b"\x00" * 12
M4A_BYTES = b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A isom" + b"\x00" * 16
MP4_BYTES = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41" + b"\x00" * 16
WEBM_BYTES = (
    b"\x1a\x45\xdf\xa3\x9f"
    b"\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\xf3\x81\x08"
    b"\x42\x82\x84webm\x42\x87\x81\x02\x42\x85\x81\x02"
    + b"\x00" * 16
)
MKV_BYTES = (
    b"\x1a\x45\xdf\xa3\xa3"
    b"\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\xf3\x81\x08"
    b"\x42\x82\x88matroska\x42\x87\x81\x02\x42\x85\x81\x02"
)
HEIC_BYTES = b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00mif1heic"
MOV_BYTES = b"\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  "


def send_http(sock_path, raw_request):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(5)
        sock.connect(str(sock_path))
        sock.sendall(raw_request)
        chunks = []
        while chunk := sock.recv(65536):
            chunks.append(chunk)
        return b"".join(chunks)


def parse_response(raw):
    head, _, body = raw.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = int(lines[0].split()[1])
    headers = {}
    for line in lines[1:]:
        key, _, value = line.partition(":")
        headers[key.strip().lower()] = value.strip()
    return status, headers, body


class MediaDetectionTest(unittest.TestCase):
    def test_detects_all_supported_audio_and_video_formats(self):
        cases = [
            (WAV_BYTES, "", ("audio", ".wav", "audio/wav", "/media")),
            (MP3_ID3_BYTES, "", ("audio", ".mp3", "audio/mpeg", "/media")),
            (MP3_RAW_BYTES, "", ("audio", ".mp3", "audio/mpeg", "/media")),
            (OGG_OPUS_BYTES, "", ("audio", ".ogg", "audio/ogg", "/media")),
            (OGG_THEORA_BYTES, "", ("video", ".ogg", "video/ogg", "/media")),
            (M4A_BYTES, "", ("audio", ".m4a", "audio/mp4", "/media")),
            (MP4_BYTES, "audio/mp4", ("audio", ".m4a", "audio/mp4", "/media")),
            (MP4_BYTES, "audio/x-m4a", ("audio", ".m4a", "audio/mp4", "/media")),
            (MP4_BYTES, "", ("video", ".mp4", "video/mp4", "/media")),
            (WEBM_BYTES, "", ("video", ".webm", "video/webm", "/media")),
            (WEBM_BYTES, "audio/webm; codecs=opus", ("audio", ".webm", "audio/webm", "/media")),
        ]
        for payload, content_type, expected in cases:
            with self.subTest(expected=expected, content_type=content_type):
                detected = media.detect_upload_type(payload, content_type=content_type)
                self.assertIsNotNone(detected)
                self.assertEqual((detected.kind, detected.ext, detected.mime, detected.route), expected)

    def test_rejects_unsupported_containers_and_spoofed_headers(self):
        rejected = [
            b"",
            b"plain text",
            b"ID3 not valid synchsafe\xff\xff\xff\xff",
            b"\xff\xf1\x50\x80\x00\x00",  # ADTS AAC (layer 0)
            b"\xff\xeb\x90\x00",          # reserved MPEG version
            b"\xff\xfb\xf0\x00",          # invalid bitrate 0xF
            b"\xff\xfb\x9c\x00",          # invalid sample rate 0x3
            b"OggS\x01\x02" + b"\x00" * 24,  # invalid Ogg version
            b"OggS\x00\x80" + b"\x00" * 24,  # invalid Ogg header flags
            MKV_BYTES,
            HEIC_BYTES,
            MOV_BYTES,
            b"\x00\x00\x00\x0cftypisom",  # box size < 16
            b"\x00\x00\x00\x17ftypisom\x00\x00\x00\x00isom",  # non-4-byte aligned ftyp
            b"\x1a\x45\xdf\xa3\x84\x42\x82\x84",  # truncated EBML
        ]
        for payload in rejected:
            with self.subTest(payload=payload[:16]):
                self.assertIsNone(media.detect_upload_type(payload, content_type="audio/wav"))

    def test_no_crosstalk_between_images_and_media(self):
        self.assertIsNone(media.detect_media_type(PNG_BYTES))
        self.assertIsNone(media.detect_media_type(WEBP_BYTES))
        self.assertIsNone(media.detect_image_type(WAV_BYTES))
        self.assertEqual(media.detect_upload_type(PNG_BYTES).route, "/image")
        self.assertEqual(media.detect_upload_type(WEBP_BYTES).route, "/image")
        self.assertEqual(media.detect_upload_type(WAV_BYTES).route, "/media")


class ByteRangeParserTest(unittest.TestCase):
    def test_valid_single_byte_ranges(self):
        self.assertIsNone(media.parse_byte_range(None, 100))
        self.assertIsNone(media.parse_byte_range("items=0-5", 100))
        self.assertEqual(media.parse_byte_range("bytes=0-0", 100), media.ByteRange(0, 0, 100))
        self.assertEqual(media.parse_byte_range("bytes=0-9", 100), media.ByteRange(0, 9, 100))
        self.assertEqual(media.parse_byte_range("BYTES=10-19", 100), media.ByteRange(10, 19, 100))
        self.assertEqual(media.parse_byte_range("bytes=80-", 100), media.ByteRange(80, 99, 100))
        self.assertEqual(media.parse_byte_range("bytes=50-999", 100), media.ByteRange(50, 99, 100))
        self.assertEqual(media.parse_byte_range("bytes=-10", 100), media.ByteRange(90, 99, 100))
        self.assertEqual(media.parse_byte_range("bytes=-500", 100), media.ByteRange(0, 99, 100))

    def test_invalid_multi_and_unsatisfiable_ranges(self):
        bad = [
            "",
            "bytes",
            "bytes=",
            "bytes=-",
            "bytes=-0",
            "bytes=10-5",
            "bytes=100-",
            "bytes=100-110",
            "bytes=0-1, 2-3",
            "bytes=0-1,2-3",
            "bytes=+0-5",
            "bytes=0- 5",
            "bytes=a-b",
            "bytes=1-2-3",
        ]
        for header in bad:
            with self.subTest(header=header):
                with self.assertRaises(media.RangeNotSatisfiableError):
                    media.parse_byte_range(header, 100)

        with self.assertRaises(media.RangeNotSatisfiableError):
            media.parse_byte_range("bytes=0-0", 0)
        with self.assertRaises(media.RangeNotSatisfiableError):
            media.parse_range_headers(["bytes=0-1", "bytes=2-3"], 100)


class ContentLengthParserTest(unittest.TestCase):
    def _headers(self, pairs):
        msg = Message()
        for key, value in pairs:
            msg.add_header(key, value)
        return msg

    def test_strict_content_length_parsing(self):
        self.assertEqual(media.parse_content_length(self._headers([("Content-Length", "42")])), 42)
        bad_cases = [
            [],
            [("Content-Length", "0")],
            [("Content-Length", "-1")],
            [("Content-Length", "+10")],
            [("Content-Length", "1_000")],
            [("Content-Length", "abc")],
            [("Content-Length", "10"), ("Content-Length", "10")],
            [("Content-Length", "10"), ("Transfer-Encoding", "chunked")],
        ]
        for pairs in bad_cases:
            with self.subTest(pairs=pairs):
                with self.assertRaises(media.UploadError):
                    media.parse_content_length(self._headers(pairs))


class MediaFileResolutionTest(unittest.TestCase):
    def test_resolves_valid_media_and_rejects_unsafe_or_mismatched_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            valid_mp4 = root / "clip.mp4"
            valid_mp4.write_bytes(MP4_BYTES)
            valid_link = root / "alias.mp4"
            valid_link.symlink_to(valid_mp4)
            fake_mp4 = root / "fake.mp4"
            fake_mp4.write_bytes(b"secret text")
            wrong_ext = root / "wav_as_mp3.mp3"
            wrong_ext.write_bytes(WAV_BYTES)
            img = root / "pic.png"
            img.write_bytes(PNG_BYTES)
            empty_mp4 = root / "empty.mp4"
            empty_mp4.write_bytes(b"")
            fifo = root / "pipe.mp4"
            os.mkfifo(fifo)

            for path in (valid_mp4, valid_link):
                fh, detected, size = media.open_media_file(str(path))
                with fh:
                    self.assertEqual(os.fstat(fh.fileno()).st_ino, valid_mp4.stat().st_ino)
                    self.assertEqual(detected, media.MediaType("video", ".mp4", "video/mp4"))
                    self.assertEqual(size, len(MP4_BYTES))

            for bad_path in (
                "",
                "relative.mp4",
                f"{valid_mp4}\x00.mp4",
                "/proc/self/environ",
                str(root),
                str(fake_mp4),
                str(wrong_ext),
                str(img),
                str(empty_mp4),
                str(fifo),
            ):
                with self.subTest(bad_path=bad_path):
                    self.assertIsNone(media.open_media_file(bad_path))

            self.assertIsNone(media.resolve_image_file(f"{img}\x00.png"))
            self.assertIsNone(media.resolve_image_file(str(valid_mp4)))
            self.assertIsNone(media.resolve_image_file(str(fifo)))


class MediaServerIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.http_sock = root / "http.sock"
        self.upload_dir = root / "uploads"
        self.srv = server.Server(str(self.http_sock), server.Handler)
        self.srv.owner = "owner@example"
        self.srv.upload_dir = self.upload_dir
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=2)
        self.tmp.cleanup()

    def _upload(self, data, content_type="", login="owner@example", extra_headers=""):
        headers = [
            "POST /upload HTTP/1.1",
            "Host: x",
            f"Content-Length: {len(data)}",
            "Connection: close",
        ]
        if login is not None:
            headers.append(f"Tailscale-User-Login: {login}")
        if content_type:
            headers.append(f"Content-Type: {content_type}")
        if extra_headers:
            headers.append(extra_headers)
        raw = ("\r\n".join(headers) + "\r\n\r\n").encode("latin-1") + data
        return parse_response(send_http(self.http_sock, raw))

    def _request(self, method, target, login="owner@example", extra_headers=()):
        headers = [f"{method} {target} HTTP/1.1", "Host: x", "Connection: close"]
        if login is not None:
            headers.append(f"Tailscale-User-Login: {login}")
        headers.extend(extra_headers)
        raw = ("\r\n".join(headers) + "\r\n\r\n").encode("latin-1")
        return parse_response(send_http(self.http_sock, raw))

    def test_upload_and_stream_all_media_formats_and_preserve_image(self):
        samples = [
            (WAV_BYTES, "audio/wav", ".wav", "audio/wav", "/media"),
            (MP3_ID3_BYTES, "audio/mpeg", ".mp3", "audio/mpeg", "/media"),
            (MP3_RAW_BYTES, "", ".mp3", "audio/mpeg", "/media"),
            (OGG_OPUS_BYTES, "audio/ogg", ".ogg", "audio/ogg", "/media"),
            (M4A_BYTES, "audio/mp4", ".m4a", "audio/mp4", "/media"),
            (MP4_BYTES, "video/mp4", ".mp4", "video/mp4", "/media"),
            (WEBM_BYTES, "video/webm", ".webm", "video/webm", "/media"),
            (PNG_BYTES, "image/png", ".png", "image/png", "/image"),
        ]
        for payload, req_ctype, ext, resp_mime, route in samples:
            with self.subTest(ext=ext):
                status, _, body = self._upload(payload, content_type=req_ctype)
                self.assertEqual(status, 200)
                parsed = json.loads(body)
                self.assertEqual(set(parsed.keys()), {"path", "url"})
                saved = Path(parsed["path"])
                self.assertEqual(saved.suffix, ext)
                self.assertEqual(saved.read_bytes(), payload)
                self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)
                self.assertEqual(parsed["url"], f"{route}?path={quote(str(saved), safe='/')}")

                # Correct endpoint serves the file.
                status, headers, fetched = self._request("GET", parsed["url"])
                self.assertEqual(status, 200)
                self.assertEqual(headers["content-type"], resp_mime)
                self.assertEqual(headers["x-content-type-options"], "nosniff")
                self.assertEqual(headers["cache-control"], "private, max-age=3600")
                self.assertEqual(fetched, payload)
                if route == "/media":
                    self.assertEqual(headers["accept-ranges"], "bytes")

                # Cross-endpoint isolation: /image rejects media, /media rejects images.
                other_route = "/image" if route == "/media" else "/media"
                status, _, _ = self._request("GET", f"{other_route}?path={quote(str(saved), safe='/')}")
                self.assertEqual(status, 404)

    def test_owner_only_enforcement_on_media_get_head_and_upload(self):
        status, _, body = self._upload(MP4_BYTES)
        self.assertEqual(status, 200)
        url = json.loads(body)["url"]

        for login in (None, "stranger@example"):
            self.assertEqual(self._request("GET", url, login=login)[0], 403)
            self.assertEqual(self._request("HEAD", url, login=login)[0], 403)
            self.assertEqual(self._upload(WAV_BYTES, login=login)[0], 403)

        # Only the owner upload exists on disk.
        self.assertEqual(len(list(self.upload_dir.iterdir())), 1)

    def test_single_byte_ranges_head_and_large_streaming(self):
        # 200 KiB synthetic WAV with deterministic byte pattern to test multi-chunk streaming.
        pattern = bytes(i % 251 for i in range(200 * 1024))
        wav = WAV_BYTES[:12] + pattern
        status, _, body = self._upload(wav, content_type="audio/wav")
        self.assertEqual(status, 200)
        url = json.loads(body)["url"]
        total = len(wav)

        # Full HEAD returns headers and empty body.
        status, headers, resp_body = self._request("HEAD", url)
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "audio/wav")
        self.assertEqual(headers["content-length"], str(total))
        self.assertEqual(headers["accept-ranges"], "bytes")
        self.assertEqual(resp_body, b"")

        # Range across chunk boundaries (64 KiB boundary).
        status, headers, resp_body = self._request("GET", url, extra_headers=["Range: bytes=60000-140000"])
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-range"], f"bytes 60000-140000/{total}")
        self.assertEqual(headers["content-length"], "80001")
        self.assertEqual(headers["accept-ranges"], "bytes")
        self.assertEqual(resp_body, wav[60000:140001])

        # HEAD with Range returns 206 headers and empty body.
        status, headers, resp_body = self._request("HEAD", url, extra_headers=["Range: bytes=0-15"])
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-range"], f"bytes 0-15/{total}")
        self.assertEqual(headers["content-length"], "16")
        self.assertEqual(resp_body, b"")

        # Open-ended range from near end.
        start = total - 25
        status, headers, resp_body = self._request("GET", url, extra_headers=[f"Range: bytes={start}-"])
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-range"], f"bytes {start}-{total - 1}/{total}")
        self.assertEqual(resp_body, wav[start:])

        # Suffix range.
        status, headers, resp_body = self._request("GET", url, extra_headers=["Range: bytes=-32"])
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-range"], f"bytes {total - 32}-{total - 1}/{total}")
        self.assertEqual(resp_body, wav[-32:])

        # Clamped end past EOF.
        status, headers, resp_body = self._request("GET", url, extra_headers=[f"Range: bytes={total - 10}-9999999"])
        self.assertEqual(status, 206)
        self.assertEqual(headers["content-range"], f"bytes {total - 10}-{total - 1}/{total}")
        self.assertEqual(resp_body, wav[-10:])

        # Unknown unit ignored -> 200 full body.
        status, headers, resp_body = self._request("GET", url, extra_headers=["Range: items=0-10"])
        self.assertEqual(status, 200)
        self.assertEqual(len(resp_body), total)

        # Multi-range, duplicate Range, out-of-bounds, and malformed -> 416 with Content-Range: bytes */total.
        for bad_headers in (
            ["Range: bytes=0-10, 20-30"],
            ["Range: bytes=0-10", "Range: bytes=20-30"],
            [f"Range: bytes={total}-"],
            ["Range: bytes=20-10"],
            ["Range: bytes=-0"],
            ["Range: bytes=abc-def"],
        ):
            with self.subTest(bad_headers=bad_headers):
                status, headers, _ = self._request("GET", url, extra_headers=bad_headers)
                self.assertEqual(status, 416)
                self.assertEqual(headers["content-range"], f"bytes */{total}")
                self.assertEqual(headers["accept-ranges"], "bytes")

    def test_upload_limits_and_incomplete_upload_cleanup(self):
        self.srv.upload_limits = {"image": 64, "audio": 128, "video": 256}

        # Exact boundaries succeed.
        self.assertEqual(self._upload(PNG_BYTES.ljust(64, b"\x00"))[0], 200)
        self.assertEqual(self._upload(WAV_BYTES.ljust(128, b"\x00"))[0], 200)
        self.assertEqual(self._upload(MP4_BYTES.ljust(256, b"\x00"))[0], 200)
        before = set(self.upload_dir.iterdir())
        self.assertEqual(len(before), 3)

        # 1 byte over each kind's limit returns 413 and leaves no orphan files.
        self.assertEqual(self._upload(PNG_BYTES.ljust(65, b"\x00"))[0], 413)
        self.assertEqual(self._upload(WAV_BYTES.ljust(129, b"\x00"))[0], 413)
        self.assertEqual(self._upload(MP4_BYTES.ljust(257, b"\x00"))[0], 413)
        self.assertEqual(set(self.upload_dir.iterdir()), before)

        # Reject Transfer-Encoding: chunked.
        self.assertEqual(self._upload(WAV_BYTES, extra_headers="Transfer-Encoding: chunked")[0], 400)

        # Truncated upload after header cleans up partial file.
        self.srv.upload_limits = {"image": 1024, "audio": 10000, "video": 10000}
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(3)
            sock.connect(str(self.http_sock))
            partial = WAV_BYTES.ljust(1024, b"\x00")
            req = (
                "POST /upload HTTP/1.1\r\nHost: x\r\nTailscale-User-Login: owner@example\r\n"
                "Content-Length: 4096\r\nConnection: close\r\n\r\n"
            ).encode("latin-1") + partial
            sock.sendall(req)
            sock.shutdown(socket.SHUT_WR)
            chunks = []
            while chunk := sock.recv(65536):
                chunks.append(chunk)
        status, _, _ = parse_response(b"".join(chunks))
        self.assertEqual(status, 400)
        self.assertEqual(set(self.upload_dir.iterdir()), before)


if __name__ == "__main__":
    unittest.main()
