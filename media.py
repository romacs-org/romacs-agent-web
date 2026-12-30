"""Media type detection, validation, upload limits, and byte-range streaming."""
from __future__ import annotations

import os
import re
import stat
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO
from urllib.parse import quote

FORBIDDEN_PREFIXES = ("/proc", "/sys", "/dev")
HEADER_BYTES = 512
STREAM_CHUNK_BYTES = 65536

MAX_IMAGE_BYTES = 20 * 1024 * 1024
MAX_AUDIO_BYTES = 50 * 1024 * 1024
MAX_VIDEO_BYTES = 100 * 1024 * 1024
DEFAULT_UPLOAD_LIMITS: dict[str, int] = {
    "image": MAX_IMAGE_BYTES,
    "audio": MAX_AUDIO_BYTES,
    "video": MAX_VIDEO_BYTES,
}

IMAGE_TYPES: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
}
MEDIA_EXTENSIONS = frozenset({".wav", ".mp3", ".ogg", ".m4a", ".mp4", ".webm"})

_M4A_BRANDS = frozenset({b"M4A ", b"M4B "})
_MP4_BRANDS = frozenset({
    b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6",
    b"mp41", b"mp42", b"M4V ", b"avc1", b"dash", b"f4v ", b"mp71",
    b"MSNV", b"ndas", b"ndsc", b"ndsh", b"ndsm", b"ndsp", b"ndss",
    b"ndxc", b"ndxh", b"ndxm", b"ndxp", b"ndxs",
})
_M4A_MIME_HINTS = frozenset({"audio/mp4", "audio/x-m4a", "audio/m4a"})
_ASCII_DIGITS = re.compile(r"[0-9]{1,20}")


@dataclass(frozen=True)
class MediaType:
    kind: str  # "image", "audio", or "video"
    ext: str
    mime: str

    @property
    def route(self) -> str:
        return "/image" if self.kind == "image" else "/media"


@dataclass(frozen=True)
class ByteRange:
    start: int
    end: int
    total: int

    @property
    def length(self) -> int:
        return self.end - self.start + 1

    @property
    def content_range(self) -> str:
        return f"bytes {self.start}-{self.end}/{self.total}"


class UploadError(ValueError):
    """Base error for rejected uploads."""

    def __init__(self, message: str, bytes_read: int = 0):
        super().__init__(message)
        self.bytes_read = bytes_read


class UnsupportedMediaError(UploadError):
    """Uploaded bytes did not match a supported image, audio, or video format."""


class UploadTooLargeError(UploadError):
    """Upload exceeded the configured size limit for its media kind."""


class IncompleteUploadError(UploadError):
    """Client closed the request stream before sending Content-Length bytes."""


class RangeNotSatisfiableError(ValueError):
    """Range header is malformed, multi-range, or outside the file bounds."""


def _normalize_mime_hint(content_type: str) -> str:
    return content_type.split(";", 1)[0].strip().lower() if content_type else ""


def _read_ebml_vint(data: bytes, offset: int, mask_marker: bool) -> tuple[int, int] | None:
    if offset >= len(data):
        return None
    first = data[offset]
    if first == 0:
        return None
    width = 1
    marker = 0x80
    while width <= 8 and not (first & marker):
        marker >>= 1
        width += 1
    if width > 8 or offset + width > len(data):
        return None
    value = (first & (marker - 1)) if mask_marker else first
    for byte in data[offset + 1 : offset + width]:
        value = (value << 8) | byte
    return value, offset + width


def _is_webm_header(head: bytes) -> bool:
    if len(head) < 12 or head[:4] != b"\x1a\x45\xdf\xa3":
        return False
    parsed = _read_ebml_vint(head, 4, mask_marker=True)
    if parsed is None:
        return False
    ebml_size, pos = parsed
    limit = min(len(head), pos + ebml_size)
    while pos < limit:
        elem = _read_ebml_vint(head, pos, mask_marker=False)
        if elem is None:
            return False
        elem_id, pos = elem
        size_parsed = _read_ebml_vint(head, pos, mask_marker=True)
        if size_parsed is None:
            return False
        elem_size, pos = size_parsed
        end = pos + elem_size
        if end > limit:
            return False
        if elem_id == 0x4282:
            return head[pos:end].rstrip(b"\x00") == b"webm"
        pos = end
    return False


def _is_mp3_header(head: bytes) -> bool:
    if len(head) >= 10 and head[:3] == b"ID3":
        if head[3] in (2, 3, 4) and head[4] != 0xFF and all(b < 0x80 for b in head[6:10]):
            return True
    if len(head) < 4 or head[0] != 0xFF or (head[1] & 0xE0) != 0xE0:
        return False
    version = (head[1] >> 3) & 0x03
    layer = (head[1] >> 1) & 0x03
    bitrate = (head[2] >> 4) & 0x0F
    sample_rate = (head[2] >> 2) & 0x03
    return version != 0x01 and layer == 0x01 and bitrate != 0x0F and sample_rate != 0x03


def _is_ogg_header(head: bytes) -> bool:
    return len(head) >= 6 and head[:5] == b"OggS\x00" and (head[5] & 0xF8) == 0


def _ogg_has_theora(head: bytes) -> bool:
    if len(head) < 27:
        return False
    payload_offset = 27 + head[26]
    return head[payload_offset : payload_offset + 7] == b"\x80theora"


def _detect_isobmff(head: bytes, mime_hint: str, ext_hint: str) -> MediaType | None:
    if len(head) < 16 or head[4:8] != b"ftyp":
        return None
    box_size = int.from_bytes(head[:4], "big")
    if box_size < 16 or box_size > 4096 or box_size % 4 != 0:
        return None
    major = head[8:12]
    if major not in _M4A_BRANDS and major not in _MP4_BRANDS:
        return None
    if ext_hint == ".m4a":
        return MediaType("audio", ".m4a", "audio/mp4")
    if ext_hint == ".mp4":
        return MediaType("video", ".mp4", "video/mp4") if major in _MP4_BRANDS else None
    if major in _M4A_BRANDS or mime_hint in _M4A_MIME_HINTS:
        return MediaType("audio", ".m4a", "audio/mp4")
    return MediaType("video", ".mp4", "video/mp4")


def detect_image_type(head: bytes) -> tuple[str, str] | None:
    """Identify (ext, mime) from image header magic bytes, or None."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return ".png", "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return ".jpg", "image/jpeg"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return ".gif", "image/gif"
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return ".webp", "image/webp"
    return None


def detect_media_type(head: bytes, content_type: str = "", ext_hint: str = "") -> MediaType | None:
    """Identify supported audio/video format from magic bytes, or None."""
    mime_hint = _normalize_mime_hint(content_type)
    ext = ext_hint.lower() if ext_hint else ""
    if len(head) >= 12 and head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return MediaType("audio", ".wav", "audio/wav")
    if _is_ogg_header(head):
        if _ogg_has_theora(head) or mime_hint == "video/ogg":
            return MediaType("video", ".ogg", "video/ogg")
        return MediaType("audio", ".ogg", "audio/ogg")
    if _is_webm_header(head):
        if mime_hint == "audio/webm":
            return MediaType("audio", ".webm", "audio/webm")
        return MediaType("video", ".webm", "video/webm")
    iso = _detect_isobmff(head, mime_hint, ext)
    if iso is not None:
        return iso
    if _is_mp3_header(head):
        return MediaType("audio", ".mp3", "audio/mpeg")
    return None


def detect_upload_type(head: bytes, content_type: str = "") -> MediaType | None:
    """Identify any supported upload format (image, audio, or video)."""
    image = detect_image_type(head)
    if image is not None:
        return MediaType("image", image[0], image[1])
    return detect_media_type(head, content_type=content_type)


def upload_url(path: str | Path, media_type: MediaType) -> str:
    """Build the owner-only URL for an uploaded file."""
    return f"{media_type.route}?path={quote(str(path), safe='/')}"


def limit_for_kind(kind: str, limits: dict[str, int] | None = None) -> int:
    table = DEFAULT_UPLOAD_LIMITS if limits is None else limits
    return table[kind]


def _limit_message(kind: str, limit: int) -> str:
    label = {"image": "Image", "audio": "Audio", "video": "Video"}.get(kind, "Upload")
    mib = limit / (1024 * 1024)
    size_str = f"{int(mib)} MiB" if mib.is_integer() and limit >= 1024 * 1024 else f"{limit} bytes"
    return f"{label} exceeds {size_str} limit"


def parse_content_length(headers) -> int:
    """Parse a strict single non-negative Content-Length and reject Transfer-Encoding."""
    if headers.get("Transfer-Encoding") is not None:
        raise UploadError("Transfer-Encoding is not supported")
    raw_values = headers.get_all("Content-Length") or []
    if len(raw_values) != 1:
        raise UploadError("Missing or invalid Content-Length")
    raw = raw_values[0].strip()
    if not _ASCII_DIGITS.fullmatch(raw):
        raise UploadError("Missing or invalid Content-Length")
    length = int(raw)
    if length <= 0:
        raise UploadError("Empty upload")
    return length


def parse_byte_range(header: str | None, total_size: int) -> ByteRange | None:
    """Parse a single RFC 9110 byte range.

    Returns None when no Range header is present or the unit is not bytes.
    Raises RangeNotSatisfiableError for malformed, multi-range, or out-of-bounds
    bytes ranges.
    """
    if header is None:
        return None
    raw = header.strip()
    if not raw:
        raise RangeNotSatisfiableError("Empty Range header")
    unit, sep, spec = raw.partition("=")
    if not sep:
        if unit.strip().lower() == "bytes":
            raise RangeNotSatisfiableError("Malformed bytes range")
        return None
    if unit.strip().lower() != "bytes":
        return None
    match = re.fullmatch(r"([0-9]{0,20})-([0-9]{0,20})", spec.strip())
    if not match or total_size <= 0:
        raise RangeNotSatisfiableError("Invalid byte range")
    first, last = match.groups()
    if not first:
        start = max(0, total_size - int(last or 0))
        end = total_size - 1
    else:
        start = int(first)
        end = min(int(last), total_size - 1) if last else total_size - 1
    if start > end:
        raise RangeNotSatisfiableError("Unsatisfiable byte range")
    return ByteRange(start, end, total_size)


def parse_range_headers(headers: list[str] | None, total_size: int) -> ByteRange | None:
    """Parse all Range header fields on a request, rejecting multiple Range headers."""
    if not headers:
        return None
    if len(headers) > 1:
        raise RangeNotSatisfiableError("Multiple Range headers are not supported")
    return parse_byte_range(headers[0], total_size)


def _resolve_safe_path(raw_path: str) -> Path | None:
    if raw_path.startswith("~/"):
        raw_path = os.path.expanduser(raw_path)
    if "\x00" in raw_path or not raw_path.startswith("/"):
        return None
    try:
        file = Path(raw_path).resolve(strict=True)
    except (OSError, ValueError):
        return None
    text = str(file)
    if any(text == prefix or text.startswith(prefix + "/") for prefix in FORBIDDEN_PREFIXES):
        return None
    return file


def _open_regular_file(path: Path) -> tuple[BinaryIO, int] | None:
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(str(path), flags)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size <= 0:
            os.close(fd)
            return None
        return os.fdopen(fd, "rb"), info.st_size
    except OSError:
        os.close(fd)
        return None


def open_media_file(raw_path: str, *, image=False) -> tuple[BinaryIO, MediaType, int] | None:
    """Validate and stream from the same regular file descriptor."""
    file = _resolve_safe_path(raw_path)
    if file is None:
        return None
    ext = file.suffix.lower()
    if ext not in (IMAGE_TYPES if image else MEDIA_EXTENSIONS):
        return None
    opened = _open_regular_file(file)
    if opened is None:
        return None
    fh, size = opened
    try:
        head = fh.read(HEADER_BYTES)
    except OSError:
        fh.close()
        return None
    if image:
        detected = detect_upload_type(head)
        if detected and detected.kind == "image":
            return fh, detected, size
    else:
        detected = detect_media_type(head, ext_hint=ext)
        if detected and detected.ext == ext:
            return fh, detected, size
    fh.close()
    return None


def resolve_image_file(raw_path: str) -> tuple[Path, str] | None:
    opened = open_media_file(raw_path, image=True)
    if opened is None:
        return None
    fh, detected, _size = opened
    fh.close()
    return Path(raw_path).expanduser().resolve(), detected.mime


def read_exact(stream: BinaryIO, length: int) -> bytes | None:
    """Read exactly length bytes from a stream, or None on premature EOF."""
    chunks: list[bytes] = []
    remaining = length
    while remaining > 0:
        chunk = stream.read(min(STREAM_CHUNK_BYTES, remaining))
        if not chunk:
            return None
        chunks.append(chunk)
        remaining -= len(chunk)
    return b"".join(chunks)


def _create_upload_file(upload_dir: Path, ext: str) -> tuple[Path, BinaryIO]:
    upload_dir.mkdir(parents=True, exist_ok=True)
    try:
        upload_dir.chmod(0o700)
    except OSError:
        pass
    dest = (upload_dir / f"{uuid.uuid4().hex}{ext}").resolve()
    fd = os.open(str(dest), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        return dest, os.fdopen(fd, "wb")
    except BaseException:
        os.close(fd)
        dest.unlink(missing_ok=True)
        raise


def save_upload_stream(
    stream: BinaryIO,
    length: int,
    upload_dir: Path,
    content_type: str = "",
    limits: dict[str, int] | None = None,
) -> tuple[Path, MediaType]:
    """Validate and stream an upload to upload_dir with 0600 permissions."""
    if length <= 0:
        raise UploadError("Empty upload")
    table = DEFAULT_UPLOAD_LIMITS if limits is None else limits
    max_limit = max(table.values())
    if length > max_limit:
        raise UploadTooLargeError(_limit_message("upload", max_limit), bytes_read=0)

    head_len = min(length, HEADER_BYTES)
    head = read_exact(stream, head_len)
    if head is None:
        raise IncompleteUploadError("Incomplete upload", bytes_read=length)

    detected = detect_upload_type(head, content_type=content_type)
    if detected is None:
        raise UnsupportedMediaError(
            "Unsupported media format (use PNG, JPEG, GIF, WebP, WAV, MP3, OGG, M4A, MP4, or WebM)",
            bytes_read=head_len,
        )

    kind_limit = limit_for_kind(detected.kind, table)
    if length > kind_limit:
        raise UploadTooLargeError(_limit_message(detected.kind, kind_limit), bytes_read=head_len)

    dest, fh = _create_upload_file(upload_dir, detected.ext)
    try:
        with fh:
            fh.write(head)
            remaining = length - len(head)
            while remaining > 0:
                chunk = stream.read(min(STREAM_CHUNK_BYTES, remaining))
                if not chunk:
                    raise IncompleteUploadError("Incomplete upload", bytes_read=length)
                fh.write(chunk)
                remaining -= len(chunk)
    except BaseException:
        dest.unlink(missing_ok=True)
        raise
    return dest, detected


def stream_file_range(
    fh: BinaryIO,
    dst: BinaryIO,
    start: int,
    length: int,
    chunk_size: int = STREAM_CHUNK_BYTES,
) -> bool:
    """Copy length bytes starting at offset start from fh to dst in bounded chunks."""
    fh.seek(start)
    remaining = length
    while remaining > 0:
        chunk = fh.read(min(chunk_size, remaining))
        if not chunk:
            return False
        try:
            dst.write(chunk)
        except OSError:
            return False
        remaining -= len(chunk)
    return True
