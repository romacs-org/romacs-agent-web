"""WebSocket compression (permessage-deflate, RFC 7692), as pure byte streams.

The relay speaks plain frames.  Each class here takes one side's bytes as
they come and gives those for the other side, so the server can compress the
browser's half of a connection without knowing what it carries.
"""
import struct
import zlib

EXTENSION = "permessage-deflate"
# What a browser may offer and still get the plain reply above: it keeps
# both windows and their whole size.
UNDERSTOOD = {"client_max_window_bits", "client_no_context_takeover"}
FIN, COMPRESSED, MASKED = 0x80, 0x40, 0x80
TAIL = b"\0\0\xff\xff"  # ends every flush, and is left out on the wire
LIMIT = 16 << 20  # of one message, far above the relay's own


def offered(header):
    """Whether the Sec-WebSocket-Extensions HEADER offers what we speak."""
    offers = ([part.strip() for part in offer.split(";")] for offer in header.split(","))
    return any(name == EXTENSION and {param.split("=")[0].strip() for param in params} <= UNDERSTOOD
               for name, *params in offers)


def unmasked(data, key):
    size = len(data)
    pad = (key * (size // 4 + 1))[:size]
    return (int.from_bytes(data, "big") ^ int.from_bytes(pad, "big")).to_bytes(size, "big")


def frame(first, payload, mask=False):
    """One frame of PAYLOAD.  A client's must have a mask: ours changes nothing."""
    size, bit = len(payload), MASKED if mask else 0
    if size < 126:
        head = struct.pack("!BB", first, bit | size)
    elif size < 1 << 16:
        head = struct.pack("!BBH", first, bit | 126, size)
    else:
        head = struct.pack("!BBQ", first, bit | 127, size)
    return head + (b"\0\0\0\0" if mask else b"") + payload


def take_frame(buffer):
    """Take the first whole frame off BUFFER: its first byte and its payload."""
    if len(buffer) < 2:
        return None
    size, start = buffer[1] & 0x7F, 2
    if size >= 126:
        width = 2 if size == 126 else 8
        start += width
        if len(buffer) < start:
            return None
        size = int.from_bytes(buffer[2:start], "big")
    if size > LIMIT:
        raise ValueError("a frame over the limit")
    key = b""
    if buffer[1] & MASKED:
        key = bytes(buffer[start:start + 4])
        start += 4
    if len(buffer) < start + size:
        return None
    first, payload = buffer[0], bytes(buffer[start:start + size])
    del buffer[:start + size]
    return first, unmasked(payload, key) if key else payload


class Recoder:
    """Bytes in, whole frames out, each data frame through `recode`."""

    def __init__(self):
        self.buffer = bytearray()

    def __call__(self, data):
        self.buffer += data
        out = []
        while (taken := take_frame(self.buffer)) is not None:
            first, payload = taken
            control = first & 0x08
            out.append(self.control(first, payload) if control else self.recode(first, payload))
        return b"".join(out)


class Deflate(Recoder):
    """The relay's frames, compressed for the browser.

    One window serves the connection, so what each session's row repeats is
    sent once.
    """

    def __init__(self):
        super().__init__()
        self.stream = zlib.compressobj(wbits=-15)

    control = staticmethod(frame)

    def recode(self, first, payload):
        data = self.stream.compress(payload) + self.stream.flush(zlib.Z_SYNC_FLUSH)
        if first & FIN:
            data = data.removesuffix(TAIL) or b"\0"
        starts = first & 0x0F
        return frame(first | COMPRESSED if starts else first, data)


class Inflate(Recoder):
    """The browser's frames, plain again for the relay."""

    def __init__(self):
        super().__init__()
        self.stream = zlib.decompressobj(wbits=-15)
        self.compressed = False  # the message under way

    def control(self, first, payload):
        return frame(first, payload, mask=True)

    def recode(self, first, payload):
        if first & 0x0F:
            self.compressed = bool(first & COMPRESSED)
        if self.compressed:
            payload = self.stream.decompress(payload + (TAIL if first & FIN else b""), LIMIT)
            if self.stream.unconsumed_tail:
                raise ValueError("a message over the limit")
        return frame(first & ~COMPRESSED, payload, mask=True)
