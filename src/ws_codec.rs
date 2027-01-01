use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::{Buf, BufMut, BytesMut};
use flate2::{Compress, Compression, Decompress, FlushCompress, FlushDecompress, Status};
use sha1_smol::Sha1;

pub const EXTENSION: &str = "permessage-deflate";
pub const FRAME_LIMIT: usize = 16 << 20;
pub const MESSAGE_LIMIT: usize = 1024 * 1024;

const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const FIN: u8 = 0x80;
const RSV1: u8 = 0x40;
const MASKED: u8 = 0x80;
const DEFLATE_TAIL: [u8; 4] = [0x00, 0x00, 0xff, 0xff];

pub const OP_CONT: u8 = 0x0;
pub const OP_TEXT: u8 = 0x1;
pub const OP_BINARY: u8 = 0x2;
pub const OP_CLOSE: u8 = 0x8;
pub const OP_PING: u8 = 0x9;
pub const OP_PONG: u8 = 0xA;

#[derive(Debug, PartialEq, Eq)]
pub enum WsError {
    Protocol(&'static str),
    TooLarge,
    Compression,
    Utf8,
}

#[derive(Debug, PartialEq, Eq)]
pub struct RawFrame {
    pub first: u8,
    pub payload: BytesMut,
}

#[derive(Debug, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
    Ping(Vec<u8>),
    Pong(Vec<u8>),
    Close(Vec<u8>),
}

/// Compute `Sec-WebSocket-Accept` from `Sec-WebSocket-Key`.
pub fn accept_key(key: &str) -> String {
    let mut sha = Sha1::new();
    sha.update(key.trim().as_bytes());
    sha.update(WS_GUID.as_bytes());
    STANDARD.encode(sha.digest().bytes())
}

/// Whether `Sec-WebSocket-Extensions` offers a compatible `permessage-deflate` config.
pub fn deflate_offered(header: &str) -> bool {
    header.split(',').any(|offer| {
        let mut parts = offer.split(';').map(str::trim);
        if parts.next() != Some(EXTENSION) {
            return false;
        }
        parts.all(|param| {
            if param.is_empty() {
                return true;
            }
            let name = param.split('=').next().unwrap_or("").trim();
            matches!(
                name,
                "client_max_window_bits" | "client_no_context_takeover"
            )
        })
    })
}

pub fn unmask_in_place(data: &mut [u8], mask: [u8; 4]) {
    for (i, byte) in data.iter_mut().enumerate() {
        *byte ^= mask[i & 3];
    }
}

fn parse_payload_len(buf: &[u8]) -> Result<Option<(usize, usize)>, WsError> {
    match buf[1] & 0x7f {
        len @ 0..=125 => Ok(Some((usize::from(len), 2))),
        126 => Ok((buf.len() >= 4).then(|| (usize::from(u16::from_be_bytes([buf[2], buf[3]])), 4))),
        _ => {
            if buf.len() < 10 {
                return Ok(None);
            }
            let raw = u64::from_be_bytes([
                buf[2], buf[3], buf[4], buf[5], buf[6], buf[7], buf[8], buf[9],
            ]);
            let len = usize::try_from(raw).map_err(|_| WsError::TooLarge)?;
            Ok(Some((len, 10)))
        }
    }
}

/// Parse one complete WebSocket frame from `buf`, leaving any trailing bytes intact.
pub fn take_frame(
    buf: &mut BytesMut,
    require_masked: bool,
    max_payload: usize,
) -> Result<Option<RawFrame>, WsError> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let first = buf[0];
    let is_control = (first & 0x08) != 0;
    let is_masked = (buf[1] & MASKED) != 0;
    if require_masked && !is_masked {
        return Err(WsError::Protocol("unmasked client frame"));
    }
    let Some((payload_len, offset)) = parse_payload_len(buf)? else {
        return Ok(None);
    };
    if is_control && ((first & FIN) == 0 || payload_len > 125) {
        return Err(WsError::Protocol("invalid control frame"));
    }
    if payload_len > max_payload {
        return Err(WsError::TooLarge);
    }
    let mask_end = offset + if is_masked { 4 } else { 0 };
    let total = mask_end.checked_add(payload_len).ok_or(WsError::TooLarge)?;
    if buf.len() < total {
        return Ok(None);
    }
    let mask = is_masked.then(|| [buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]]);
    buf.advance(mask_end);
    let mut payload = buf.split_to(payload_len);
    if let Some(key) = mask {
        unmask_in_place(&mut payload, key);
    }
    Ok(Some(RawFrame { first, payload }))
}

/// Append one unmasked server-to-client WebSocket frame into `out`.
pub fn encode_frame(first: u8, payload: &[u8], out: &mut BytesMut) {
    out.put_u8(first);
    let len = payload.len();
    if len < 126 {
        out.put_u8(len as u8);
    } else if len < 65_536 {
        out.put_u8(126);
        out.put_u16(len as u16);
    } else {
        out.put_u8(127);
        out.put_u64(len as u64);
    }
    out.extend_from_slice(payload);
}

pub struct PerMessageDeflate {
    stream: Compress,
}

impl PerMessageDeflate {
    pub fn new() -> Self {
        // Level 2 gives ~87% compression on agent JSON at ~3x the speed of default level 6.
        Self {
            stream: Compress::new(Compression::new(2), false),
        }
    }

    pub fn compress_frame(&mut self, payload: &[u8], out: &mut BytesMut) -> Result<(), WsError> {
        let mut packed = Vec::with_capacity((payload.len() / 4).max(64));
        let mut consumed = 0usize;
        let mut buf = [0u8; 16_384];
        loop {
            let before_in = self.stream.total_in();
            let before_out = self.stream.total_out();
            let status = self
                .stream
                .compress(&payload[consumed..], &mut buf, FlushCompress::Sync)
                .map_err(|_| WsError::Compression)?;
            consumed += (self.stream.total_in() - before_in) as usize;
            let written = (self.stream.total_out() - before_out) as usize;
            packed.extend_from_slice(&buf[..written]);
            if consumed == payload.len() && written < buf.len() && status != Status::BufError {
                break;
            }
            if written == 0 && consumed == payload.len() {
                break;
            }
        }
        let body = packed.strip_suffix(&DEFLATE_TAIL).unwrap_or(&packed);
        let body = if body.is_empty() { &[0u8][..] } else { body };
        encode_frame(FIN | RSV1 | OP_TEXT, body, out);
        Ok(())
    }
}

impl Default for PerMessageDeflate {
    fn default() -> Self {
        Self::new()
    }
}

pub struct PerMessageInflate {
    stream: Decompress,
}

impl PerMessageInflate {
    pub fn new() -> Self {
        Self {
            stream: Decompress::new(false),
        }
    }

    pub fn decompress(&mut self, input: &[u8], max_out: usize) -> Result<Vec<u8>, WsError> {
        let mut out = Vec::with_capacity(input.len().min(max_out));
        let mut consumed = 0usize;
        let mut scratch = [0u8; 16_384];
        loop {
            let before_in = self.stream.total_in();
            let before_out = self.stream.total_out();
            let status = self
                .stream
                .decompress(&input[consumed..], &mut scratch, FlushDecompress::Sync)
                .map_err(|_| WsError::Compression)?;
            consumed += (self.stream.total_in() - before_in) as usize;
            let written = (self.stream.total_out() - before_out) as usize;
            if out.len() + written > max_out {
                return Err(WsError::TooLarge);
            }
            out.extend_from_slice(&scratch[..written]);
            if consumed == input.len() && written < scratch.len() && status != Status::BufError {
                break;
            }
            if written == 0 && consumed == input.len() {
                break;
            }
        }
        Ok(out)
    }
}

impl Default for PerMessageInflate {
    fn default() -> Self {
        Self::new()
    }
}

/// Reassembles fragmented WebSocket frames (and optional permessage-deflate) into whole messages.
pub struct MessageDecoder {
    inflater: Option<PerMessageInflate>,
    max_message: usize,
    pending_opcode: Option<u8>,
    pending_compressed: bool,
    pending_buf: Vec<u8>,
}

impl MessageDecoder {
    pub fn new(deflate: bool, max_message: usize) -> Self {
        Self {
            inflater: deflate.then(PerMessageInflate::new),
            max_message,
            pending_opcode: None,
            pending_compressed: false,
            pending_buf: Vec::new(),
        }
    }

    fn finish_message(&mut self) -> Result<WsMessage, WsError> {
        let op = self.pending_opcode.take().unwrap_or(OP_BINARY);
        let compressed = std::mem::take(&mut self.pending_compressed);
        let raw = std::mem::take(&mut self.pending_buf);
        let payload = if compressed {
            let mut with_tail = raw;
            with_tail.extend_from_slice(&DEFLATE_TAIL);
            self.inflater
                .as_mut()
                .ok_or(WsError::Compression)?
                .decompress(&with_tail, self.max_message)?
        } else if raw.len() > self.max_message {
            return Err(WsError::TooLarge);
        } else {
            raw
        };
        if op == OP_TEXT {
            Ok(WsMessage::Text(String::from_utf8(payload).map_err(|_| WsError::Utf8)?))
        } else {
            Ok(WsMessage::Binary(payload))
        }
    }

    pub fn push_frame(&mut self, frame: RawFrame) -> Result<Option<WsMessage>, WsError> {
        let opcode = frame.first & 0x0f;
        let fin = (frame.first & FIN) != 0;
        let rsv1 = (frame.first & RSV1) != 0;
        match opcode {
            OP_PING => return Ok(Some(WsMessage::Ping(frame.payload.to_vec()))),
            OP_PONG => return Ok(Some(WsMessage::Pong(frame.payload.to_vec()))),
            OP_CLOSE => return Ok(Some(WsMessage::Close(frame.payload.to_vec()))),
            OP_TEXT | OP_BINARY => {
                if self.pending_opcode.is_some() {
                    return Err(WsError::Protocol("new data frame mid-message"));
                }
                if rsv1 && self.inflater.is_none() {
                    return Err(WsError::Protocol("unexpected RSV1 without deflate"));
                }
                self.pending_opcode = Some(opcode);
                self.pending_compressed = rsv1;
                self.pending_buf.clear();
            }
            OP_CONT if self.pending_opcode.is_none() || rsv1 => {
                return Err(WsError::Protocol("unexpected continuation frame"));
            }
            OP_CONT => {}
            _ => return Err(WsError::Protocol("unknown opcode")),
        }
        if self.pending_buf.len() + frame.payload.len() > FRAME_LIMIT {
            return Err(WsError::TooLarge);
        }
        self.pending_buf.extend_from_slice(&frame.payload);
        if fin { self.finish_message().map(Some) } else { Ok(None) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn masked_client_frame(first: u8, payload: &[u8], key: [u8; 4]) -> BytesMut {
        let mut out = BytesMut::new();
        out.put_u8(first);
        let len = payload.len();
        if len < 126 {
            out.put_u8(MASKED | len as u8);
        } else if len < 65_536 {
            out.put_u8(MASKED | 126);
            out.put_u16(len as u16);
        } else {
            out.put_u8(MASKED | 127);
            out.put_u64(len as u64);
        }
        out.extend_from_slice(&key);
        let mut masked = payload.to_vec();
        unmask_in_place(&mut masked, key);
        out.extend_from_slice(&masked);
        out
    }

    #[test]
    fn accepts_rfc6455_test_vector_and_deflate_offers() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert!(deflate_offered("permessage-deflate; client_max_window_bits"));
        assert!(deflate_offered("permessage-deflate"));
        assert!(deflate_offered(
            "x-other, permessage-deflate; client_max_window_bits=15"
        ));
        assert!(!deflate_offered(""));
        assert!(!deflate_offered(
            "permessage-deflate; server_max_window_bits=10"
        ));
        assert!(!deflate_offered(
            "permessage-deflate; server_no_context_takeover"
        ));
    }

    #[test]
    fn deflate_roundtrips_with_sliding_window_and_rejects_bombs() {
        let mut enc = PerMessageDeflate::new();
        let mut dec = MessageDecoder::new(true, MESSAGE_LIMIT);
        let big = r#"{"rows":[{"id":1,"title":"Session"}]}"#.repeat(2000);
        let mut wire = BytesMut::new();
        enc.compress_frame(big.as_bytes(), &mut wire).unwrap();
        assert!(wire.len() < big.len() / 20);
        let frame = take_frame(&mut wire, false, FRAME_LIMIT).unwrap().unwrap();
        assert_eq!(dec.push_frame(frame).unwrap(), Some(WsMessage::Text(big)));

        // Interleaved ping inside fragmented compressed client message.
        let mut c_enc = PerMessageDeflate::new();
        let mut c_wire = BytesMut::new();
        c_enc.compress_frame(b"hello world", &mut c_wire).unwrap();
        let compressed = take_frame(&mut c_wire, false, FRAME_LIMIT).unwrap().unwrap();
        let mid = compressed.payload.len() / 2;
        let mut stream = BytesMut::new();
        stream.extend_from_slice(&masked_client_frame(
            RSV1 | OP_TEXT,
            &compressed.payload[..mid],
            [1, 2, 3, 4],
        ));
        stream.extend_from_slice(&masked_client_frame(FIN | OP_PING, b"hi", [5, 6, 7, 8]));
        stream.extend_from_slice(&masked_client_frame(
            FIN | OP_CONT,
            &compressed.payload[mid..],
            [9, 10, 11, 12],
        ));
        let mut server_dec = MessageDecoder::new(true, MESSAGE_LIMIT);
        let mut messages = Vec::new();
        while let Some(f) = take_frame(&mut stream, true, FRAME_LIMIT).unwrap() {
            if let Some(m) = server_dec.push_frame(f).unwrap() {
                messages.push(m);
            }
        }
        assert_eq!(
            messages,
            vec![
                WsMessage::Ping(b"hi".to_vec()),
                WsMessage::Text("hello world".to_owned()),
            ]
        );

        // Bomb exceeding max_message is rejected.
        let mut bomb_enc = PerMessageDeflate::new();
        let mut bomb_wire = BytesMut::new();
        bomb_enc
            .compress_frame(&vec![b'a'; 200_000], &mut bomb_wire)
            .unwrap();
        let bomb_frame = take_frame(&mut bomb_wire, false, FRAME_LIMIT)
            .unwrap()
            .unwrap();
        let mut small_dec = MessageDecoder::new(true, 1024);
        assert_eq!(small_dec.push_frame(bomb_frame), Err(WsError::TooLarge));
    }
}
