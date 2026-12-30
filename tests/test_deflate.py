import json
import unittest
import zlib

import deflate


def browser_frame(first, payload, key=b"\x01\x02\x03\x04"):
    head = deflate.frame(first, deflate.unmasked(payload, key), mask=True)
    at = len(head) - len(payload)
    return head[:at - 4] + key + head[at:]


def frames(data):
    buffer = bytearray(data)
    found = []
    while (taken := deflate.take_frame(buffer)) is not None:
        found.append(taken)
    return found, bytes(buffer)


class OfferTest(unittest.TestCase):
    def test_accepts_what_browsers_offer_and_nothing_that_binds_us(self):
        self.assertTrue(deflate.offered("permessage-deflate; client_max_window_bits"))
        self.assertTrue(deflate.offered("permessage-deflate"))
        self.assertTrue(deflate.offered("x-other, permessage-deflate; client_max_window_bits=15"))
        self.assertFalse(deflate.offered(""))
        self.assertFalse(deflate.offered("permessage-deflate; server_max_window_bits=10"))
        self.assertFalse(deflate.offered("permessage-deflate; server_no_context_takeover"))


class StreamTest(unittest.TestCase):
    def test_what_the_relay_sends_reads_the_same_and_repeats_cost_little(self):
        rows = [json.dumps({"rows": [{"id": n, "title": f"Session {n}"} for n in range(size)]}).encode()
                for size in (1, 5, 9000, 5)]
        wire = b"".join(deflate.frame(0x81, row) for row in rows)
        send = deflate.Deflate()
        # As it comes from a socket: in pieces that heed no frame.
        out = b"".join(send(wire[at:at + 1000]) for at in range(0, len(wire), 1000))
        found, left = frames(out)
        self.assertEqual((len(found), left), (4, b""))
        read = zlib.decompressobj(wbits=-15)
        for (first, payload), row in zip(found, rows, strict=True):
            self.assertEqual(first, 0xC1)
            self.assertEqual(read.decompress(payload + deflate.TAIL), row)
        self.assertLess(len(out), len(wire) / 5)
        self.assertLess(len(found[3][1]), len(rows[3]) / 3)

    def test_what_the_browser_sends_is_plain_and_masked_for_the_relay(self):
        write = zlib.compressobj(wbits=-15)
        texts = ["αβγ hello".encode(), b"hello " * 30000]
        read = deflate.Inflate()
        for text in texts:
            packed = (write.compress(text) + write.flush(zlib.Z_SYNC_FLUSH)).removesuffix(deflate.TAIL)
            wire = browser_frame(0xC1, packed)
            out = b"".join(read(wire[at:at + 7]) for at in range(0, len(wire), 7))
            self.assertTrue(out[1] & deflate.MASKED)
            self.assertEqual(frames(out), ([(0x81, text)], b""))

    def test_a_message_in_parts_a_plain_one_and_a_ping(self):
        write = zlib.compressobj(wbits=-15)
        parts = [write.compress(b"first ") + write.flush(zlib.Z_SYNC_FLUSH),
                 (write.compress(b"second") + write.flush(zlib.Z_SYNC_FLUSH)).removesuffix(deflate.TAIL)]
        wire = (browser_frame(0x41, parts[0]) + browser_frame(0x89, b"ping") + browser_frame(0x80, parts[1])
                + browser_frame(0x81, b"plain"))
        self.assertEqual(frames(deflate.Inflate()(wire))[0],
                         [(0x01, b"first "), (0x89, b"ping"), (0x80, b"second"), (0x81, b"plain")])
        self.assertEqual(deflate.Deflate()(deflate.frame(0x88, b"\x03\xe8")), deflate.frame(0x88, b"\x03\xe8"))

    def test_refuses_what_would_fill_the_memory(self):
        with self.assertRaises(ValueError):
            deflate.Deflate()(b"\x81\x7f" + (deflate.LIMIT + 1).to_bytes(8, "big"))
        write = zlib.compressobj(wbits=-15)
        bomb = write.compress(bytes(deflate.LIMIT + 1000)) + write.flush(zlib.Z_SYNC_FLUSH)
        with self.assertRaises(ValueError):
            deflate.Inflate()(browser_frame(0xC1, bomb))
