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

/// One RFB connection between the runtime and the desktop's VNC server.
pub(crate) enum RfbStream {
    Tcp(TcpStream),
    Unix(UnixStream),
    UnixWatch(RfbWatchStream),
}

impl RfbStream {
    pub(crate) fn unix(stream: UnixStream, watch_only: bool) -> Self {
        if watch_only {
            Self::UnixWatch(RfbWatchStream::new(stream))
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
            Self::UnixWatch(stream) => {
                let (r, w) = stream.stream.into_split();
                (
                    RfbReader::Unix(r),
                    RfbWriter::UnixWatch(RfbWatchWriter {
                        inner: w,
                        filter: stream.filter,
                        pending: stream.pending,
                        pending_offset: stream.pending_offset,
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
            Self::UnixWatch(stream) => Pin::new(&mut stream.stream).poll_read(cx, buf),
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
            Self::UnixWatch(stream) => Pin::new(stream).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_flush(cx),
            Self::Unix(stream) => Pin::new(stream).poll_flush(cx),
            Self::UnixWatch(stream) => Pin::new(stream).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Tcp(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::Unix(stream) => Pin::new(stream).poll_shutdown(cx),
            Self::UnixWatch(stream) => Pin::new(stream).poll_shutdown(cx),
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
    UnixWatch(RfbWatchWriter),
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

/// A Unix RFB stream whose client-to-server writes are filtered to discard
/// pointer, keyboard, clipboard and desktop-resize messages.
pub(crate) struct RfbWatchStream {
    stream: UnixStream,
    filter: RfbWatchFilter,
    pending: Vec<u8>,
    pending_offset: usize,
}

impl RfbWatchStream {
    fn new(stream: UnixStream) -> Self {
        Self {
            stream,
            filter: RfbWatchFilter::new(),
            pending: Vec::new(),
            pending_offset: 0,
        }
    }
}

pub(crate) struct RfbWatchWriter {
    inner: UnixWriteHalf,
    filter: RfbWatchFilter,
    pending: Vec<u8>,
    pending_offset: usize,
}

fn drain_pending<W: AsyncWrite + Unpin>(
    writer: &mut W,
    cx: &mut Context<'_>,
    pending: &mut Vec<u8>,
    pending_offset: &mut usize,
) -> Poll<io::Result<()>> {
    while *pending_offset < pending.len() {
        match Pin::new(&mut *writer).poll_write(cx, &pending[*pending_offset..]) {
            Poll::Pending => return Poll::Pending,
            Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
            Poll::Ready(Ok(0)) => {
                return Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "RFB socket closed",
                )));
            }
            Poll::Ready(Ok(written)) => *pending_offset += written,
        }
    }
    pending.clear();
    *pending_offset = 0;
    Poll::Ready(Ok(()))
}

fn write_filtered<W: AsyncWrite + Unpin>(
    writer: &mut W,
    cx: &mut Context<'_>,
    filter: &mut RfbWatchFilter,
    pending: &mut Vec<u8>,
    pending_offset: &mut usize,
    buf: &[u8],
) -> Poll<io::Result<usize>> {
    match drain_pending(writer, cx, pending, pending_offset) {
        Poll::Pending => return Poll::Pending,
        Poll::Ready(Err(error)) => return Poll::Ready(Err(error)),
        Poll::Ready(Ok(())) => {}
    }
    if buf.is_empty() {
        return Poll::Ready(Ok(0));
    }
    if let Err(error) = filter.feed(buf, pending) {
        return Poll::Ready(Err(error));
    }
    // Flush whatever the kernel accepts right now; any remainder stays buffered
    // and applies backpressure on the next write or flush.
    let _ = drain_pending(writer, cx, pending, pending_offset);
    Poll::Ready(Ok(buf.len()))
}

impl AsyncWrite for RfbWatchStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        write_filtered(
            &mut this.stream,
            cx,
            &mut this.filter,
            &mut this.pending,
            &mut this.pending_offset,
            buf,
        )
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match drain_pending(&mut this.stream, cx, &mut this.pending, &mut this.pending_offset) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.stream).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match drain_pending(&mut this.stream, cx, &mut this.pending, &mut this.pending_offset) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.stream).poll_shutdown(cx),
        }
    }
}

impl AsyncWrite for RfbWatchWriter {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let this = self.get_mut();
        write_filtered(
            &mut this.inner,
            cx,
            &mut this.filter,
            &mut this.pending,
            &mut this.pending_offset,
            buf,
        )
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match drain_pending(&mut this.inner, cx, &mut this.pending, &mut this.pending_offset) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.inner).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        match drain_pending(&mut this.inner, cx, &mut this.pending, &mut this.pending_offset) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(error)) => Poll::Ready(Err(error)),
            Poll::Ready(Ok(())) => Pin::new(&mut this.inner).poll_shutdown(cx),
        }
    }
}

/// Stateful RFB 3.x client-to-server watch-only filter.
///
/// Forwards display negotiation and frame requests (`SetPixelFormat`,
/// `SetEncodings`, `FramebufferUpdateRequest`, `ClientFence`,
/// `EnableContinuousUpdates`), silently drops input and mutation messages
/// (`KeyEvent`, `PointerEvent`, `ClientCutText`, `SetDesktopSize`,
/// `QEMUExtendedKeyEvent`), and fails closed on unknown opcodes so a viewer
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
    CutTextHeader { buf: [u8; 7], len: usize },
    FenceHeader { buf: [u8; 8], len: usize },
    DesktopSizeHeader { buf: [u8; 7], len: usize },
    QemuSubType,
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
                    let take = (12 - *len).min(input.len() - i);
                    buf[*len..*len + take].copy_from_slice(&input[i..i + take]);
                    *len += take;
                    i += take;
                    if *len == 12 {
                        if !buf.starts_with(b"RFB ") || buf[11] != b'\n' {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "invalid RFB client protocol version",
                            ));
                        }
                        out.extend_from_slice(buf);
                        self.state = if buf == b"RFB 003.003\n" {
                            State::HandshakeClientInit
                        } else {
                            State::HandshakeSecurityType
                        };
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
                    let take = (3 - *len).min(input.len() - i);
                    buf[*len..*len + take].copy_from_slice(&input[i..i + take]);
                    *len += take;
                    i += take;
                    if *len == 3 {
                        let count = usize::from(u16::from_be_bytes([buf[1], buf[2]]));
                        if count > 2048 {
                            return Err(io::Error::new(
                                io::ErrorKind::InvalidData,
                                "RFB SetEncodings count exceeds limit",
                            ));
                        }
                        out.extend_from_slice(buf);
                        self.state = if count == 0 {
                            State::MessageStart
                        } else {
                            State::ForwardBytes(count * 4)
                        };
                    }
                }
                State::CutTextHeader { buf, len } => {
                    let take = (7 - *len).min(input.len() - i);
                    buf[*len..*len + take].copy_from_slice(&input[i..i + take]);
                    *len += take;
                    i += take;
                    if *len == 7 {
                        let text_len =
                            u32::from_be_bytes([buf[3], buf[4], buf[5], buf[6]]) as usize;
                        self.state = if text_len == 0 {
                            State::MessageStart
                        } else {
                            State::SkipBytes(text_len)
                        };
                    }
                }
                State::FenceHeader { buf, len } => {
                    let take = (8 - *len).min(input.len() - i);
                    buf[*len..*len + take].copy_from_slice(&input[i..i + take]);
                    *len += take;
                    i += take;
                    if *len == 8 {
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
                    let take = (7 - *len).min(input.len() - i);
                    buf[*len..*len + take].copy_from_slice(&input[i..i + take]);
                    *len += take;
                    i += take;
                    if *len == 7 {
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
                            // SetEncodings: 4-byte header + 4 * num_encodings
                            out.push(msg_type);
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
                            // PointerEvent: 6 bytes total (dropped)
                            self.state = State::SkipBytes(5);
                        }
                        6 => {
                            // ClientCutText: 8-byte header + len (dropped)
                            self.state = State::CutTextHeader {
                                buf: [0; 7],
                                len: 0,
                            };
                        }
                        248 => {
                            // ClientFence (TigerVNC): 9-byte header + payload
                            out.push(msg_type);
                            self.state = State::FenceHeader {
                                buf: [0; 8],
                                len: 0,
                            };
                        }
                        250 => {
                            // EnableContinuousUpdates: 10 bytes total
                            out.push(msg_type);
                            self.state = State::ForwardBytes(9);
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

    #[test]
    fn watch_filter_forwards_display_requests_and_drops_input_across_chunk_boundaries() {
        let mut wire = Vec::new();
        // Handshake: RFB 3.8 + SecurityType None (1) + ClientInit (shared=1)
        wire.extend_from_slice(b"RFB 003.008\n");
        wire.push(1);
        wire.push(1);
        // SetPixelFormat (20 bytes)
        let set_pixel = [0u8; 20];
        wire.extend_from_slice(&set_pixel);
        // SetEncodings (2 encodings -> 4 + 8 = 12 bytes)
        let set_encodings = [2, 0, 0, 2, 0, 0, 0, 7, 0xff, 0xff, 0xfe, 0xc7];
        wire.extend_from_slice(&set_encodings);
        // PointerEvent (6 bytes -> dropped)
        wire.extend_from_slice(&[5, 1, 0, 100, 0, 200]);
        // KeyEvent (8 bytes -> dropped)
        wire.extend_from_slice(&[4, 1, 0, 0, 0, 0, 0, 65]);
        // ClientCutText (8 + 5 bytes -> dropped)
        wire.extend_from_slice(&[6, 0, 0, 0, 0, 0, 0, 5]);
        wire.extend_from_slice(b"hello");
        // SetDesktopSize (8 + 16 bytes -> dropped)
        wire.extend_from_slice(&[251, 0, 5, 0, 3, 32, 1, 0]);
        wire.extend_from_slice(&[0u8; 16]);
        // QEMUExtendedKeyEvent (12 bytes -> dropped)
        wire.extend_from_slice(&[255, 0, 0, 1, 0, 0, 0, 65, 0, 0, 0, 30]);
        // EnableContinuousUpdates (10 bytes -> forwarded)
        let continuous = [250, 1, 0, 0, 0, 0, 5, 0, 3, 32];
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
        expected.extend_from_slice(&set_encodings);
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
    fn watch_filter_fails_closed_on_unknown_opcodes() {
        let mut filter = RfbWatchFilter::new();
        let mut out = Vec::new();
        filter.feed(b"RFB 003.008\n\x01\x01", &mut out).unwrap();
        assert!(filter.feed(&[99], &mut out).is_err());
    }
}
