//! RFB stream abstraction for cloud desktops: supports both TigerVNC Unix
//! domain sockets (with server-side watch-only input filtering) and legacy
//! `x11vnc` loopback TCP sockets.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::tcp::{OwnedReadHalf as TcpReadHalf, OwnedWriteHalf as TcpWriteHalf};
use tokio::net::unix::{OwnedReadHalf as UnixReadHalf, OwnedWriteHalf as UnixWriteHalf};
use tokio::net::{TcpStream, UnixStream};

/// RFB pseudo-encodings that enable input/resize/clipboard extensions and must
/// not be negotiated on a watch-only connection.
const WATCH_DISALLOWED_ENCODINGS: [i32; 4] = [
    -316,                       // ExtendedMouseButtons (7-byte PointerEvent)
    -308,                       // ExtendedDesktopSize (SetDesktopSize)
    -258,                       // QEMUExtendedKeyEvent
    0xC0A1_E5CE_u32 as i32,     // ExtendedClipboard
];

/// One RFB connection between the runtime and the desktop's VNC server.
pub(crate) enum RfbStream {
    Tcp(TcpStream),
    Unix(UnixStream),
    UnixWatch(RfbWatch<UnixStream>),
}

impl RfbStream {
    pub(crate) fn unix(stream: UnixStream, watch_only: bool) -> Self {
        if watch_only {
            Self::UnixWatch(RfbWatch::new(stream))
        } else {
            Self::Unix(stream)
        }
    }

    pub(crate) fn into_split(self) -> (RfbReader, RfbWriter) {
        match self {
            Self::Tcp(stream) => {
                let (r, w) = stream.into_split();
                (RfbReader::Tcp(r), RfbWriter::Tcp(w))
            }
            Self::Unix(stream) => {
                let (r, w) = stream.into_split();
                (RfbReader::Unix(r), RfbWriter::Unix(w))
            }
            Self::UnixWatch(watch) => {
                let (r, w) = watch.inner.into_split();
                (
                    RfbReader::Unix(r),
                    RfbWriter::UnixWatch(RfbWatch {
                        inner: w,
                        filter: watch.filter,
                        pending: watch.pending,
                        pending_offset: watch.pending_offset,
                        awaiting_source_len: watch.awaiting_source_len,
                    }),
                )
            }
        }
    }
}

impl AsyncRead for RfbStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_read(cx, buf),
            Self::Unix(stream) => Pin::new(stream).poll_read(cx, buf),
            Self::UnixWatch(watch) => Pin::new(&mut watch.inner).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for RfbStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_write(cx, buf),
            Self::Unix(stream) => Pin::new(stream).poll_write(cx, buf),
            Self::UnixWatch(watch) => Pin::new(watch).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_flush(cx),
            Self::Unix(stream) => Pin::new(stream).poll_flush(cx),
            Self::UnixWatch(watch) => Pin::new(watch).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::Unix(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::UnixWatch(watch) => Pin::new(watch).poll_shutdown(cx),
        }
    }
}

pub(crate) enum RfbReader {
    Tcp(TcpReadHalf),
    Unix(UnixReadHalf),
}

impl AsyncRead for RfbReader {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(reader) => Pin::new(reader).poll_read(cx, buf),
            Self::Unix(reader) => Pin::new(reader).poll_read(cx, buf),
        }
    }
}

pub(crate) enum RfbWriter {
    Tcp(TcpWriteHalf),
    Unix(UnixWriteHalf),
    UnixWatch(RfbWatch<UnixWriteHalf>),
}

impl AsyncWrite for RfbWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Tcp(writer) => Pin::new(writer).poll_write(cx, buf),
            Self::Unix(writer) => Pin::new(writer).poll_write(cx, buf),
            Self::UnixWatch(writer) => Pin::new(writer).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(writer) => Pin::new(writer).poll_flush(cx),
            Self::Unix(writer) => Pin::new(writer).poll_flush(cx),
            Self::UnixWatch(writer) => Pin::new(writer).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(writer) => Pin::new(writer).poll_shutdown(cx),
            Self::Unix(writer) => Pin::new(writer).poll_shutdown(cx),
            Self::UnixWatch(writer) => Pin::new(writer).poll_shutdown(cx),
        }
    }
}

/// An RFB writer wrapper whose client-to-server writes are filtered to discard
/// pointer, keyboard, clipboard and desktop-resize messages.
///
/// Guarantees filtered bytes are flushed to `inner` before `poll_write` reports
/// readiness so callers that do not invoke `poll_flush` (such as
/// `ports::write_checked`) never leave bytes stranded or miss socket errors.
pub(crate) struct RfbWatch<W> {
    inner: W,
    filter: RfbWatchFilter,
    pending: Vec<u8>,
    pending_offset: usize,
    awaiting_source_len: usize,
}

impl<W> RfbWatch<W> {
    pub(crate) fn new(inner: W) -> Self {
        Self {
            inner,
            filter: RfbWatchFilter::new(),
            pending: Vec::new(),
            pending_offset: 0,
            awaiting_source_len: 0,
        }
    }

    fn drain_pending(&mut self, cx: &mut Context<'_>) -> Poll<io::Result<()>>
    where
        W: AsyncWrite + Unpin,
    {
        while self.pending_offset < self.pending.len() {
            match Pin::new(&mut self.inner).poll_write(cx, &self.pending[self.pending_offset..]) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(error)) => {
                    self.pending.clear();
                    self.pending_offset = 0;
                    self.awaiting_source_len = 0;
                    return Poll::Ready(Err(error));
                }
                Poll::Ready(Ok(0)) => {
                    self.pending.clear();
                    self.pending_offset = 0;
                    self.awaiting_source_len = 0;
                    return Poll::Ready(Err(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "RFB socket closed",
                    )));
                }
                Poll::Ready(Ok(written)) => self.pending_offset += written,
            }
        }
        self.pending.clear();
        self.pending_offset = 0;
        Poll::Ready(Ok(()))
    }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for RfbWatch<W> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        if this.awaiting_source_len == 0 {
            if buf.is_empty() {
                return Poll::Ready(Ok(0));
            }
            if let Err(error) = this.filter.feed(buf, &mut this.pending) {
                return Poll::Ready(Err(error));
            }
            this.awaiting_source_len = buf.len();
        }
        match this.drain_pending(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => {
                let consumed = std::mem::take(&mut this.awaiting_source_len);
                Poll::Ready(Ok(consumed))
            }
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match this.drain_pending(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.inner).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match this.drain_pending(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.inner).poll_shutdown(cx),
        }
    }
}

/// Stateful RFB 3.x client-to-server watch-only filter.
///
/// Forwards display negotiation and frame requests (`SetPixelFormat`, sanitized
/// `SetEncodings`, `FramebufferUpdateRequest`, `EnableContinuousUpdates`,
/// `ClientFence`), silently drops input and mutation messages (`KeyEvent`,
/// `PointerEvent`, `ClientCutText`, `SetDesktopSize`, `QEMUExtendedKeyEvent`),
/// and fails closed on unsupported versions or unknown opcodes so a viewer
/// cannot smuggle input through an unrecognized extension.
#[derive(Debug)]
pub(crate) struct RfbWatchFilter {
    state: State,
}

#[derive(Debug)]
enum State {
    HandshakeVersion { buf: [u8; 12], len: usize },
    HandshakeSecurityType,
    HandshakeClientInit,
    MessageStart,
    ForwardBytes(usize),
    SkipBytes(usize),
    SetEncodingsHeader { buf: [u8; 3], len: usize },
    SetEncodingsPayload { buf: Vec<u8>, target: usize },
    CutTextHeader { buf: [u8; 7], len: usize },
    FenceHeader { buf: [u8; 8], len: usize },
    DesktopSizeHeader { buf: [u8; 7], len: usize },
    QemuSubType,
}

fn fill_fixed(buf: &mut [u8], len: &mut usize, input: &[u8], i: &mut usize) -> bool {
    let take = (buf.len() - *len).min(input.len() - *i);
    buf[*len..*len + take].copy_from_slice(&input[*i..*i + take]);
    *len += take;
    *i += take;
    *len == buf.len()
}

impl RfbWatchFilter {
    pub(crate) fn new() -> Self {
        Self {
            state: State::HandshakeVersion {
                buf: [0; 12],
                len: 0,
            },
        }
    }

    pub(crate) fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> io::Result<()> {
        let mut i = 0;
        while i < input.len() {
            match &mut self.state {
                State::HandshakeVersion { buf, len } => {
                    if fill_fixed(buf, len, input, &mut i) {
                        match &*buf {
                            b"RFB 003.003\n" => {
                                out.extend_from_slice(buf);
                                self.state = State::HandshakeClientInit;
                            }
                            b"RFB 003.007\n" | b"RFB 003.008\n" => {
                                out.extend_from_slice(buf);
                                self.state = State::HandshakeSecurityType;
                            }
                            _ => {
                                return Err(io::Error::new(
                                    io::ErrorKind::InvalidData,
                                    "unsupported RFB client protocol version",
                                ));
                            }
                        }
                    }
                }
                State::HandshakeSecurityType => {
                    let security_type = input[i];
                    i += 1;
                    if security_type != 1 {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "unexpected RFB security type",
                        ));
                    }
                    out.push(security_type);
                    self.state = State::HandshakeClientInit;
                }
                State::HandshakeClientInit => {
                    out.push(input[i]);
                    i += 1;
                    self.state = State::MessageStart;
                }
                State::ForwardBytes(remaining) => {
                    let take = (*remaining).min(input.len() - i);
                    out.extend_from_slice(&input[i..i + take]);
                    *remaining -= take;
                    i += take;
                    if *remaining == 0 {
                        self.state = State::MessageStart;
                    }
                }
                State::SkipBytes(remaining) => {
                    let take = (*remaining).min(input.len() - i);
                    *remaining -= take;
                    i += take;
                    if *remaining == 0 {
                        self.state = State::MessageStart;
                    }
                }
                State::SetEncodingsHeader { buf, len } => {
                    if fill_fixed(buf, len, input, &mut i) {
                        let count = usize::from(u16::from_be_bytes([buf[1], buf[2]]));
                        if count > 2048 {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "RFB SetEncodings count exceeds limit",
                            ));
                        }
                        if count == 0 {
                            out.extend_from_slice(&[2, 0, 0, 0]);
                            self.state = State::MessageStart;
                        } else {
                            let target = count * 4;
                            self.state = State::SetEncodingsPayload {
                                buf: Vec::with_capacity(target),
                                target,
                            };
                        }
                    }
                }
                State::SetEncodingsPayload { buf, target } => {
                    let take = (*target - buf.len()).min(input.len() - i);
                    buf.extend_from_slice(&input[i..i + take]);
                    i += take;
                    if buf.len() == *target {
                        let mut kept = Vec::with_capacity(buf.len());
                        for chunk in buf.as_chunks::<4>().0 {
                            let encoding = i32::from_be_bytes(*chunk);
                            if !WATCH_DISALLOWED_ENCODINGS.contains(&encoding) {
                                kept.extend_from_slice(chunk);
                            }
                        }
                        let new_count = (kept.len() / 4) as u16;
                        out.extend_from_slice(&[2, 0]);
                        out.extend_from_slice(&new_count.to_be_bytes());
                        out.extend_from_slice(&kept);
                        self.state = State::MessageStart;
                    }
                }
                State::CutTextHeader { buf, len } => {
                    if fill_fixed(buf, len, input, &mut i) {
                        // Standard ClientCutText uses a non-negative length;
                        // ExtendedClipboard uses negative i32 length (-bytes).
                        let raw_len = i32::from_be_bytes([buf[3], buf[4], buf[5], buf[6]]);
                        let text_len = raw_len.unsigned_abs() as usize;
                        self.state = if text_len == 0 {
                            State::MessageStart
                        } else {
                            State::SkipBytes(text_len)
                        };
                    }
                }
                State::FenceHeader { buf, len } => {
                    if fill_fixed(buf, len, input, &mut i) {
                        let payload_len = usize::from(buf[7]);
                        if payload_len > 64 {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "RFB ClientFence payload exceeds limit",
                            ));
                        }
                        out.extend_from_slice(buf);
                        self.state = if payload_len == 0 {
                            State::MessageStart
                        } else {
                            State::ForwardBytes(payload_len)
                        };
                    }
                }
                State::DesktopSizeHeader { buf, len } => {
                    if fill_fixed(buf, len, input, &mut i) {
                        let screens = usize::from(buf[5]);
                        self.state = if screens == 0 {
                            State::MessageStart
                        } else {
                            State::SkipBytes(screens * 16)
                        };
                    }
                }
                State::QemuSubType => {
                    let sub = input[i];
                    i += 1;
                    match sub {
                        0 => self.state = State::SkipBytes(10), // QEMUExtendedKeyEvent
                        _ => {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "disallowed RFB QEMU message in watch mode",
                            ));
                        }
                    }
                }
                State::MessageStart => {
                    let msg_type = input[i];
                    i += 1;
                    match msg_type {
                        0 => {
                            // SetPixelFormat: 20 bytes total
                            out.push(msg_type);
                            self.state = State::ForwardBytes(19);
                        }
                        2 => {
                            // SetEncodings: 4-byte header + 4 * num_encodings (sanitized)
                            self.state = State::SetEncodingsHeader {
                                buf: [0; 3],
                                len: 0,
                            };
                        }
                        3 => {
                            // FramebufferUpdateRequest: 10 bytes total
                            out.push(msg_type);
                            self.state = State::ForwardBytes(9);
                        }
                        4 => {
                            // KeyEvent: 8 bytes total (dropped)
                            self.state = State::SkipBytes(7);
                        }
                        5 => {
                            // PointerEvent: 6 bytes total (dropped; ExtendedMouseButtons is stripped)
                            self.state = State::SkipBytes(5);
                        }
                        6 => {
                            // ClientCutText / ExtendedClipboard: 8-byte header + |len| (dropped)
                            self.state = State::CutTextHeader {
                                buf: [0; 7],
                                len: 0,
                            };
                        }
                        150 => {
                            // EnableContinuousUpdates (TigerVNC/RFB): 10 bytes total
                            out.push(msg_type);
                            self.state = State::ForwardBytes(9);
                        }
                        248 => {
                            // ClientFence (TigerVNC): 9-byte header + payload
                            out.push(msg_type);
                            self.state = State::FenceHeader {
                                buf: [0; 8],
                                len: 0,
                            };
                        }
                        251 => {
                            // SetDesktopSize: 8-byte header + 16 * screens (dropped)
                            self.state = State::DesktopSizeHeader {
                                buf: [0; 7],
                                len: 0,
                            };
                        }
                        255 => {
                            // QEMU client message
                            self.state = State::QemuSubType;
                        }
                        _ => {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                format!("disallowed RFB message type {msg_type} in watch mode"),
                            ));
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn watch_filter_forwards_display_requests_sanitizes_encodings_and_drops_input() {
        let mut wire = Vec::new();
        // Handshake: RFB 3.8 + SecurityType None (1) + ClientInit (shared=1)
        wire.extend_from_slice(b"RFB 003.008\n");
        wire.push(1);
        wire.push(1);
        // SetPixelFormat (20 bytes)
        let set_pixel = [0u8; 20];
        wire.extend_from_slice(&set_pixel);
        // SetEncodings: Tight (7), ContinuousUpdates (-313), plus disallowed
        // ExtendedMouseButtons (-316), ExtendedDesktopSize (-308), ExtendedClipboard
        wire.extend_from_slice(&[2, 0, 0, 5]);
        for enc in [7i32, -313, -316, -308, 0xC0A1_E5CE_u32 as i32] {
            wire.extend_from_slice(&enc.to_be_bytes());
        }
        // PointerEvent (6 bytes -> dropped)
        wire.extend_from_slice(&[5, 1, 0, 100, 0, 200]);
        // KeyEvent (8 bytes -> dropped)
        wire.extend_from_slice(&[4, 1, 0, 0, 0, 0, 0, 65]);
        // Standard ClientCutText (8 + 5 bytes -> dropped)
        wire.extend_from_slice(&[6, 0, 0, 0, 0, 0, 0, 5]);
        wire.extend_from_slice(b"hello");
        // ExtendedClipboard ClientCutText with negative i32 length (-8 -> 8 bytes dropped)
        wire.extend_from_slice(&[6, 0, 0, 0]);
        wire.extend_from_slice(&(-8i32).to_be_bytes());
        wire.extend_from_slice(&[0u8; 8]);
        // SetDesktopSize (8 + 16 bytes -> dropped)
        wire.extend_from_slice(&[251, 0, 5, 0, 3, 32, 1, 0]);
        wire.extend_from_slice(&[0u8; 16]);
        // QEMUExtendedKeyEvent (12 bytes -> dropped)
        wire.extend_from_slice(&[255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30]);
        // EnableContinuousUpdates (opcode 150, 10 bytes -> forwarded)
        let continuous = [150, 1, 0, 0, 0, 0, 5, 0, 3, 32];
        wire.extend_from_slice(&continuous);
        // ClientFence (9 + 3 bytes -> forwarded)
        let fence = [248, 0, 0, 0, 0, 0, 0, 1, 3, 9, 8, 7];
        wire.extend_from_slice(&fence);
        // FramebufferUpdateRequest (10 bytes -> forwarded)
        let update = [3, 1, 0, 0, 0, 0, 5, 0, 3, 32];
        wire.extend_from_slice(&update);

        let mut expected = Vec::new();
        expected.extend_from_slice(b"RFB 003.008\n");
        expected.push(1);
        expected.push(1);
        expected.extend_from_slice(&set_pixel);
        // Only Tight (7) and ContinuousUpdates (-313) remain in SetEncodings.
        expected.extend_from_slice(&[2, 0, 0, 2]);
        expected.extend_from_slice(&7i32.to_be_bytes());
        expected.extend_from_slice(&(-313i32).to_be_bytes());
        expected.extend_from_slice(&continuous);
        expected.extend_from_slice(&fence);
        expected.extend_from_slice(&update);

        // Feed 1 byte at a time to stress every boundary.
        let mut filter = RfbWatchFilter::new();
        let mut out = Vec::new();
        for byte in &wire {
            filter.feed(&[*byte], &mut out).unwrap();
        }
        assert_eq!(out, expected);
    }

    #[test]
    fn watch_filter_fails_closed_on_unknown_opcodes_and_unsupported_versions() {
        let mut filter = RfbWatchFilter::new();
        let mut out = Vec::new();
        // RFC 6143 <3.7 version like 3.5 must be rejected, not desynced.
        assert!(filter.feed(b"RFB 003.005\n", &mut out).is_err());

        let mut filter = RfbWatchFilter::new();
        let mut out = Vec::new();
        filter.feed(b"RFB 003.008\n\x01\x01", &mut out).unwrap();
        // XVP (250) and arbitrary opcodes must fail closed.
        assert!(filter.feed(&[250, 0, 1, 2], &mut out).is_err());

        let mut filter = RfbWatchFilter::new();
        let mut out = Vec::new();
        filter.feed(b"RFB 003.008\n\x01\x01", &mut out).unwrap();
        assert!(filter.feed(&[99], &mut out).is_err());
    }

    struct FlakyWriter {
        written: Vec<u8>,
        pending_once: bool,
        fail: bool,
    }

    impl AsyncWrite for FlakyWriter {
        fn poll_write(
            self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<io::Result<usize>> {
            let this = self.get_mut();
            if this.fail {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "broken pipe",
                )));
            }
            if this.pending_once {
                this.pending_once = false;
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            // Write at most 4 bytes per poll to exercise partial-write draining.
            let take = buf.len().min(4);
            this.written.extend_from_slice(&buf[..take]);
            Poll::Ready(Ok(take))
        }

        fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }

        fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn watch_writer_drains_all_filtered_bytes_on_pending_and_propagates_errors() {
        let mut watch = RfbWatch::new(FlakyWriter {
            written: Vec::new(),
            pending_once: true,
            fail: false,
        });
        // Even without calling flush(), write_all must drain every filtered byte.
        watch.write_all(b"RFB 003.008\n\x01\x01").await.unwrap();
        assert_eq!(watch.inner.written, b"RFB 003.008\n\x01\x01");

        watch.inner.fail = true;
        let err = watch
            .write_all(&[3, 1, 0, 0, 0, 0, 5, 0, 3, 32])
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::BrokenPipe);
    }
}
