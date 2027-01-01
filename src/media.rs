use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use http::HeaderMap;
use percent_encoding::{AsciiSet, CONTROLS, utf8_percent_encode};
use uuid::Uuid;

pub const HEADER_BYTES: usize = 512;
pub const STREAM_CHUNK_BYTES: usize = 65_536;

pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_AUDIO_BYTES: u64 = 50 * 1024 * 1024;
pub const MAX_VIDEO_BYTES: u64 = 100 * 1024 * 1024;

const FORBIDDEN_PREFIXES: &[&str] = &["/proc", "/sys", "/dev"];

// Match Python `urllib.parse.quote(path, safe='/')`: leave A-Z a-z 0-9 - _ . ~ / unencoded.
const PATH_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'!')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'\'')
    .add(b'(')
    .add(b')')
    .add(b'*')
    .add(b'+')
    .add(b',')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}')
    .add(b'\x7f');

const M4A_BRANDS: &[[u8; 4]] = &[*b"M4A ", *b"M4B "];
const MP4_BRANDS: &[[u8; 4]] = &[
    *b"isom", *b"iso2", *b"iso3", *b"iso4", *b"iso5", *b"iso6", *b"mp41", *b"mp42", *b"M4V ",
    *b"avc1", *b"dash", *b"f4v ", *b"mp71", *b"MSNV", *b"ndas", *b"ndsc", *b"ndsh", *b"ndsm",
    *b"ndsp", *b"ndss", *b"ndxc", *b"ndxh", *b"ndxm", *b"ndxp", *b"ndxs",
];
const M4A_MIME_HINTS: &[&str] = &["audio/mp4", "audio/x-m4a", "audio/m4a"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Audio,
    Video,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MediaType {
    pub kind: MediaKind,
    pub ext: &'static str,
    pub mime: &'static str,
}

impl MediaType {
    pub const fn route(self) -> &'static str {
        match self.kind {
            MediaKind::Image => "/image",
            MediaKind::Audio | MediaKind::Video => "/media",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
    pub total: u64,
}

impl ByteRange {
    pub const fn length(self) -> u64 {
        self.end - self.start + 1
    }

    pub fn content_range(self) -> String {
        format!("bytes {}-{}/{}", self.start, self.end, self.total)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct UploadLimits {
    pub image: u64,
    pub audio: u64,
    pub video: u64,
}

impl Default for UploadLimits {
    fn default() -> Self {
        Self {
            image: MAX_IMAGE_BYTES,
            audio: MAX_AUDIO_BYTES,
            video: MAX_VIDEO_BYTES,
        }
    }
}

impl UploadLimits {
    pub const fn max_limit(self) -> u64 {
        let m = if self.image > self.audio {
            self.image
        } else {
            self.audio
        };
        if m > self.video { m } else { self.video }
    }

    pub const fn for_kind(self, kind: MediaKind) -> u64 {
        match kind {
            MediaKind::Image => self.image,
            MediaKind::Audio => self.audio,
            MediaKind::Video => self.video,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum UploadError {
    BadRequest(String),
    TooLarge(String),
    Io(String),
}

#[derive(Debug, PartialEq, Eq)]
pub struct RangeNotSatisfiable;

pub fn limit_message(label: &str, limit: u64) -> String {
    if limit >= 1024 * 1024 && limit.is_multiple_of(1024 * 1024) {
        format!("{label} exceeds {} MiB limit", limit / (1024 * 1024))
    } else {
        format!("{label} exceeds {limit} bytes limit")
    }
}

pub fn kind_label(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Image => "Image",
        MediaKind::Audio => "Audio",
        MediaKind::Video => "Video",
    }
}

fn normalize_mime_hint(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn read_ebml_vint(data: &[u8], offset: usize, mask_marker: bool) -> Option<(usize, usize)> {
    let first = *data.get(offset)?;
    if first == 0 {
        return None;
    }
    let mut width = 1usize;
    let mut marker = 0x80u8;
    while width <= 8 && (first & marker) == 0 {
        marker >>= 1;
        width += 1;
    }
    if width > 8 || offset + width > data.len() {
        return None;
    }
    let mut value = usize::from(if mask_marker { first & (marker - 1) } else { first });
    for &byte in &data[offset + 1..offset + width] {
        value = (value << 8) | usize::from(byte);
    }
    Some((value, offset + width))
}

fn is_webm_header(head: &[u8]) -> bool {
    if head.len() < 12 || &head[..4] != b"\x1a\x45\xdf\xa3" {
        return false;
    }
    let Some((ebml_size, mut pos)) = read_ebml_vint(head, 4, true) else {
        return false;
    };
    let limit = head.len().min(pos.saturating_add(ebml_size));
    while pos < limit {
        let Some((elem_id, next)) = read_ebml_vint(head, pos, false) else {
            return false;
        };
        let Some((elem_size, next)) = read_ebml_vint(head, next, true) else {
            return false;
        };
        let Some(end) = next.checked_add(elem_size) else {
            return false;
        };
        if end > limit {
            return false;
        }
        if elem_id == 0x4282 {
            let mut slice = &head[next..end];
            while slice.last() == Some(&0) {
                slice = &slice[..slice.len() - 1];
            }
            return slice == b"webm";
        }
        pos = end;
    }
    false
}

fn is_mp3_header(head: &[u8]) -> bool {
    if head.len() >= 10
        && &head[..3] == b"ID3"
        && matches!(head[3], 2..=4)
        && head[4] != 0xff
        && head[6..10].iter().all(|&b| b < 0x80)
    {
        return true;
    }
    if head.len() < 4 || head[0] != 0xff || (head[1] & 0xe0) != 0xe0 {
        return false;
    }
    let version = (head[1] >> 3) & 0x03;
    let layer = (head[1] >> 1) & 0x03;
    let bitrate = (head[2] >> 4) & 0x0f;
    let sample_rate = (head[2] >> 2) & 0x03;
    version != 0x01 && layer == 0x01 && bitrate != 0x0f && sample_rate != 0x03
}

fn is_ogg_header(head: &[u8]) -> bool {
    head.len() >= 6 && &head[..5] == b"OggS\x00" && (head[5] & 0xf8) == 0
}

fn ogg_has_theora(head: &[u8]) -> bool {
    if head.len() < 27 {
        return false;
    }
    let payload_offset = 27 + usize::from(head[26]);
    head.get(payload_offset..payload_offset + 7) == Some(b"\x80theora".as_slice())
}

fn detect_isobmff(head: &[u8], mime_hint: &str, ext_hint: &str) -> Option<MediaType> {
    if head.len() < 16 || &head[4..8] != b"ftyp" {
        return None;
    }
    let box_size = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
    if !(16..=4096).contains(&box_size) || !box_size.is_multiple_of(4) {
        return None;
    }
    let major: [u8; 4] = [head[8], head[9], head[10], head[11]];
    let is_m4a = M4A_BRANDS.contains(&major);
    let is_mp4 = MP4_BRANDS.contains(&major);
    if !is_m4a && !is_mp4 {
        return None;
    }
    if ext_hint == ".m4a" {
        return Some(MediaType {
            kind: MediaKind::Audio,
            ext: ".m4a",
            mime: "audio/mp4",
        });
    }
    if ext_hint == ".mp4" {
        return is_mp4.then_some(MediaType {
            kind: MediaKind::Video,
            ext: ".mp4",
            mime: "video/mp4",
        });
    }
    if is_m4a || M4A_MIME_HINTS.contains(&mime_hint) {
        Some(MediaType {
            kind: MediaKind::Audio,
            ext: ".m4a",
            mime: "audio/mp4",
        })
    } else {
        Some(MediaType {
            kind: MediaKind::Video,
            ext: ".mp4",
            mime: "video/mp4",
        })
    }
}

pub fn detect_image_type(head: &[u8]) -> Option<MediaType> {
    if head.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(MediaType {
            kind: MediaKind::Image,
            ext: ".png",
            mime: "image/png",
        })
    } else if head.starts_with(b"\xff\xd8\xff") {
        Some(MediaType {
            kind: MediaKind::Image,
            ext: ".jpg",
            mime: "image/jpeg",
        })
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some(MediaType {
            kind: MediaKind::Image,
            ext: ".gif",
            mime: "image/gif",
        })
    } else if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        Some(MediaType {
            kind: MediaKind::Image,
            ext: ".webp",
            mime: "image/webp",
        })
    } else {
        None
    }
}

fn mt(kind: MediaKind, ext: &'static str, mime: &'static str) -> MediaType {
    MediaType { kind, ext, mime }
}

pub fn detect_media_type(head: &[u8], content_type: &str, ext_hint: &str) -> Option<MediaType> {
    let mime_hint = normalize_mime_hint(content_type);
    let ext = ext_hint.to_ascii_lowercase();
    if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WAVE" {
        return Some(mt(MediaKind::Audio, ".wav", "audio/wav"));
    }
    if is_ogg_header(head) {
        return Some(if ogg_has_theora(head) || mime_hint == "video/ogg" {
            mt(MediaKind::Video, ".ogg", "video/ogg")
        } else {
            mt(MediaKind::Audio, ".ogg", "audio/ogg")
        });
    }
    if is_webm_header(head) {
        return Some(if mime_hint == "audio/webm" {
            mt(MediaKind::Audio, ".webm", "audio/webm")
        } else {
            mt(MediaKind::Video, ".webm", "video/webm")
        });
    }
    if let Some(iso) = detect_isobmff(head, &mime_hint, &ext) {
        return Some(iso);
    }
    is_mp3_header(head).then(|| mt(MediaKind::Audio, ".mp3", "audio/mpeg"))
}

pub fn detect_upload_type(head: &[u8], content_type: &str) -> Option<MediaType> {
    detect_image_type(head).or_else(|| detect_media_type(head, content_type, ""))
}

pub fn upload_url(path: &Path, media_type: MediaType) -> String {
    let text = path.to_string_lossy();
    let encoded = utf8_percent_encode(&text, PATH_ENCODE_SET);
    format!("{}?path={encoded}", media_type.route())
}

pub fn parse_content_length(headers: &HeaderMap) -> Result<u64, UploadError> {
    if headers.contains_key(http::header::TRANSFER_ENCODING) {
        return Err(UploadError::BadRequest(
            "Transfer-Encoding is not supported".into(),
        ));
    }
    let mut values = headers.get_all(http::header::CONTENT_LENGTH).iter();
    let first = values.next();
    if first.is_none() || values.next().is_some() {
        return Err(UploadError::BadRequest(
            "Missing or invalid Content-Length".into(),
        ));
    }
    let raw = first
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .unwrap_or("");
    if raw.is_empty() || raw.len() > 20 || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(UploadError::BadRequest(
            "Missing or invalid Content-Length".into(),
        ));
    }
    let length = raw
        .parse::<u64>()
        .map_err(|_| UploadError::BadRequest("Missing or invalid Content-Length".into()))?;
    if length == 0 {
        return Err(UploadError::BadRequest("Empty upload".into()));
    }
    Ok(length)
}

pub fn parse_byte_range(header: &str, total: u64) -> Result<Option<ByteRange>, RangeNotSatisfiable> {
    let raw = header.trim();
    if raw.is_empty() {
        return Err(RangeNotSatisfiable);
    }
    let Some((unit, spec)) = raw.split_once('=') else {
        return if raw.eq_ignore_ascii_case("bytes") {
            Err(RangeNotSatisfiable)
        } else {
            Ok(None)
        };
    };
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return Ok(None);
    }
    let spec = spec.trim();
    let Some((first, last)) = spec.split_once('-') else {
        return Err(RangeNotSatisfiable);
    };
    if total == 0
        || (first.is_empty() && last.is_empty())
        || first.len() > 20
        || last.len() > 20
        || !first.bytes().all(|b| b.is_ascii_digit())
        || !last.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(RangeNotSatisfiable);
    }
    let (start, end) = if first.is_empty() {
        let suffix: u64 = last.parse().map_err(|_| RangeNotSatisfiable)?;
        if suffix == 0 {
            return Err(RangeNotSatisfiable);
        }
        (total.saturating_sub(suffix), total - 1)
    } else {
        let start: u64 = first.parse().map_err(|_| RangeNotSatisfiable)?;
        let end = if last.is_empty() {
            total - 1
        } else {
            last.parse::<u64>()
                .map_err(|_| RangeNotSatisfiable)?
                .min(total - 1)
        };
        (start, end)
    };
    if start > end {
        return Err(RangeNotSatisfiable);
    }
    Ok(Some(ByteRange { start, end, total }))
}

pub fn parse_range_headers(
    headers: &HeaderMap,
    total: u64,
) -> Result<Option<ByteRange>, RangeNotSatisfiable> {
    let mut values = headers.get_all(http::header::RANGE).iter();
    let Some(first) = values.next() else {
        return Ok(None);
    };
    if values.next().is_some() {
        return Err(RangeNotSatisfiable);
    }
    let text = first.to_str().map_err(|_| RangeNotSatisfiable)?;
    parse_byte_range(text, total)
}

pub fn resolve_safe_path(raw: &str, home: Option<&Path>) -> Option<PathBuf> {
    if raw.contains('\0') {
        return None;
    }
    let expanded = if let Some(rest) = raw.strip_prefix("~/") {
        home?.join(rest)
    } else if raw.starts_with('/') {
        PathBuf::from(raw)
    } else {
        return None;
    };
    let canonical = std::fs::canonicalize(expanded).ok()?;
    let text = canonical.to_string_lossy();
    if FORBIDDEN_PREFIXES
        .iter()
        .any(|p| text == *p || text.starts_with(&format!("{p}/")))
    {
        return None;
    }
    Some(canonical)
}

fn is_allowed_ext(ext: &str, image: bool) -> bool {
    if image {
        matches!(ext, ".png" | ".jpg" | ".jpeg" | ".webp" | ".gif")
    } else {
        matches!(ext, ".wav" | ".mp3" | ".ogg" | ".m4a" | ".mp4" | ".webm")
    }
}

/// Validate and open a regular media file without TOCTOU between check and read.
pub fn open_media_file(raw_path: &str, image: bool) -> Option<(File, MediaType, u64)> {
    let home = crate::home_dir();
    let file = resolve_safe_path(raw_path, Some(&home))?;
    let ext = format!(
        ".{}",
        file.extension()?.to_str()?.to_ascii_lowercase()
    );
    if !is_allowed_ext(&ext, image) {
        return None;
    }
    // O_NONBLOCK avoids blocking on FIFOs before fstat verifies S_ISREG.
    const O_NONBLOCK: i32 = 0o4000;
    let mut fh = OpenOptions::new()
        .read(true)
        .custom_flags(O_NONBLOCK)
        .open(&file)
        .ok()?;
    let meta = fh.metadata().ok()?;
    if !meta.file_type().is_file() || meta.size() == 0 {
        return None;
    }
    let mut head = [0u8; HEADER_BYTES];
    let n = fh.read(&mut head).ok()?;
    let slice = &head[..n];
    let detected = if image {
        detect_image_type(slice)?
    } else {
        let mt = detect_media_type(slice, "", &ext)?;
        if mt.ext != ext {
            return None;
        }
        mt
    };
    Some((fh, detected, meta.size()))
}

pub fn create_upload_file(upload_dir: &Path, ext: &str) -> std::io::Result<(PathBuf, File)> {
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(upload_dir)?;
    let _ = std::fs::set_permissions(upload_dir, std::fs::Permissions::from_mode(0o700));
    let dir = std::fs::canonicalize(upload_dir)?;
    let dest = dir.join(format!("{}{ext}", Uuid::new_v4().simple()));
    let fh = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&dest)?;
    Ok((dest, fh))
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\0\0\0\0\0\0\0\0\0";
    const WAV: &[u8] = b"RIFF\x24\x00\x00\x00WAVEfmt \0\0\0\0";
    const MP4: &[u8] = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41";
    const M4A: &[u8] = b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A isom";
    const WEBM: &[u8] = b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\xf3\x81\x08\x42\x82\x84webm";
    const MKV: &[u8] = b"\x1a\x45\xdf\xa3\xa3\x42\x86\x81\x01\x42\xf7\x81\x01\x42\xf2\x81\x04\x42\xf3\x81\x08\x42\x82\x88matroska";

    #[test]
    fn detects_images_audio_video_and_rejects_bad_headers() {
        assert_eq!(detect_upload_type(PNG, "").unwrap().route(), "/image");
        assert_eq!(detect_upload_type(WAV, "").unwrap().ext, ".wav");
        assert_eq!(detect_upload_type(MP4, "").unwrap().ext, ".mp4");
        assert_eq!(detect_upload_type(MP4, "audio/mp4").unwrap().ext, ".m4a");
        assert_eq!(detect_upload_type(M4A, "").unwrap().ext, ".m4a");
        assert_eq!(detect_upload_type(WEBM, "").unwrap().mime, "video/webm");
        assert_eq!(
            detect_upload_type(WEBM, "audio/webm; codecs=opus")
                .unwrap()
                .mime,
            "audio/webm"
        );
        assert!(detect_upload_type(MKV, "").is_none());
        assert!(detect_upload_type(b"plain text", "audio/wav").is_none());
        assert!(detect_media_type(PNG, "", "").is_none());
    }

    #[test]
    fn parses_single_ranges_and_rejects_invalid() {
        assert_eq!(parse_byte_range("items=0-5", 100), Ok(None));
        assert_eq!(
            parse_byte_range("bytes=0-0", 100),
            Ok(Some(ByteRange {
                start: 0,
                end: 0,
                total: 100
            }))
        );
        assert_eq!(
            parse_byte_range("bytes=80-", 100),
            Ok(Some(ByteRange {
                start: 80,
                end: 99,
                total: 100
            }))
        );
        assert_eq!(
            parse_byte_range("bytes=-10", 100),
            Ok(Some(ByteRange {
                start: 90,
                end: 99,
                total: 100
            }))
        );
        for bad in [
            "",
            "bytes",
            "bytes=",
            "bytes=-",
            "bytes=-0",
            "bytes=10-5",
            "bytes=100-",
            "bytes=0-1, 2-3",
            "bytes=+0-5",
        ] {
            assert!(parse_byte_range(bad, 100).is_err(), "{bad}");
        }
    }
}
