//! Unix domain socket `SCM_RIGHTS` PTY file-descriptor handover.
//!
//! Enables live PTY master file descriptors and their serialized emulator
//! metadata to be transferred seamlessly across `terminalx-serve` restarts
//! without dropping running shells or agent processes.
//!
//! Portions of the `SCM_RIGHTS` send/receive framing are adapted from
//! MIT-licensed work (Copyright (c) 2026 Lovecast Inc., MIT License).

use serde::{Deserialize, Serialize};
use std::io;

/// Maximum serialized metadata payload accepted per handed-over PTY session (8 MiB).
pub const MAX_HANDOVER_FRAME_BYTES: usize = 8 * 1024 * 1024;

#[cfg(unix)]
const HANDOVER_MARKER_FD: u8 = 1;
#[cfg(unix)]
const HANDOVER_MARKER_DONE: u8 = 0;

/// Metadata transferred alongside a live PTY master file descriptor over `SCM_RIGHTS`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoverPtyMeta {
    pub session_id: String,
    pub pane_id: String,
    pub incarnation_id: String,
    pub pid: Option<u32>,
    #[serde(default)]
    pub pid_start_identity: Option<u64>,
    pub cols: u16,
    pub rows: u16,
    pub created_at_ms: u64,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub snapshot_ansi: String,
    #[serde(default)]
    pub scrollback_ansi: String,
    #[serde(default)]
    pub rehydrate_sequences: String,
    #[serde(default)]
    pub utf8_carry: Vec<u8>,
    #[serde(default)]
    pub output_sequence: u64,
}

#[cfg(unix)]
mod unix_impl {
    use super::*;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
    use std::os::unix::net::UnixStream;

    #[repr(C, align(8))]
    struct CmsgBuf([u8; 64]);

    /// Sends a 1-byte marker (`1`) with `fd` attached via `SCM_RIGHTS`,
    /// followed by a 4-byte big-endian length prefix and JSON-encoded [`HandoverPtyMeta`].
    pub fn send_pty_fd(
        stream: &mut UnixStream,
        fd: RawFd,
        meta: &HandoverPtyMeta,
    ) -> io::Result<()> {
        let json_bytes = serde_json::to_vec(meta)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        if json_bytes.len() > MAX_HANDOVER_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "handover metadata exceeds max frame size",
            ));
        }

        let mut marker = [HANDOVER_MARKER_FD; 1];
        let mut iov = libc::iovec {
            iov_base: marker.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut cmsg_buf = CmsgBuf([0u8; 64]);
        // SAFETY: CMSG_SPACE is a pure size calculation for one RawFd.
        let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) as usize };
        assert!(space <= cmsg_buf.0.len());

        // SAFETY: libc::msghdr is a plain C struct valid when zero-initialized.
        let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = cmsg_buf.0.as_mut_ptr().cast();
        msg.msg_controllen = space as _;

        // SAFETY: msg_control points to an aligned 64-byte buffer >= CMSG_SPACE(sizeof(RawFd)).
        unsafe {
            let cmsg = libc::CMSG_FIRSTHDR(&msg);
            if cmsg.is_null() {
                return Err(io::Error::other("CMSG_FIRSTHDR returned null"));
            }
            (*cmsg).cmsg_level = libc::SOL_SOCKET;
            (*cmsg).cmsg_type = libc::SCM_RIGHTS;
            (*cmsg).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
            std::ptr::copy_nonoverlapping(
                &fd as *const RawFd as *const u8,
                libc::CMSG_DATA(cmsg),
                std::mem::size_of::<RawFd>(),
            );
        }

        loop {
            // SAFETY: stream is a connected UnixStream and msg is fully initialized.
            let rc = unsafe { libc::sendmsg(stream.as_raw_fd(), &msg, 0) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            break;
        }

        let len_hdr = (json_bytes.len() as u32).to_be_bytes();
        stream.write_all(&len_hdr)?;
        stream.write_all(&json_bytes)?;
        stream.flush()
    }

    /// Sends the end-of-handover sentinel byte (`0`).
    pub fn send_handover_done(stream: &mut UnixStream) -> io::Result<()> {
        stream.write_all(&[HANDOVER_MARKER_DONE])?;
        stream.flush()
    }

    /// Receives one `(OwnedFd, HandoverPtyMeta)` pair, or `Ok(None)` when the
    /// end-of-handover sentinel (`0`) is received.
    ///
    /// Newly received descriptors have `FD_CLOEXEC` set immediately.
    pub fn recv_pty_fd(
        stream: &mut UnixStream,
    ) -> io::Result<Option<(OwnedFd, HandoverPtyMeta)>> {
        let mut marker = [0u8; 1];
        let mut iov = libc::iovec {
            iov_base: marker.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut cmsg_buf = CmsgBuf([0u8; 64]);
        // SAFETY: libc::msghdr is a plain C struct valid when zero-initialized.
        let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
        msg.msg_iov = &mut iov;
        msg.msg_iovlen = 1;
        msg.msg_control = cmsg_buf.0.as_mut_ptr().cast();
        msg.msg_controllen = cmsg_buf.0.len() as _;

        let n = loop {
            // SAFETY: stream is a connected UnixStream and iov/cmsg buffers are valid.
            let rc = unsafe { libc::recvmsg(stream.as_raw_fd(), &mut msg, 0) };
            if rc < 0 {
                let err = io::Error::last_os_error();
                if err.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(err);
            }
            break rc;
        };

        if n == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "handover sender disconnected before done marker",
            ));
        }

        let mut received_fds: Vec<OwnedFd> = Vec::new();
        // SAFETY: walking kernel-populated cmsg headers within cmsg_buf.
        unsafe {
            let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
            while !cmsg.is_null() {
                if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS
                {
                    let data_ptr = libc::CMSG_DATA(cmsg);
                    let hdr_len = libc::CMSG_LEN(0) as usize;
                    let cmsg_len = (*cmsg).cmsg_len as usize;
                    if cmsg_len >= hdr_len {
                        let fd_bytes = cmsg_len - hdr_len;
                        let count = fd_bytes / std::mem::size_of::<RawFd>();
                        for idx in 0..count {
                            let mut fd: RawFd = -1;
                            std::ptr::copy_nonoverlapping(
                                data_ptr.add(idx * std::mem::size_of::<RawFd>()),
                                &mut fd as *mut RawFd as *mut u8,
                                std::mem::size_of::<RawFd>(),
                            );
                            if fd >= 0 {
                                libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC);
                                received_fds.push(OwnedFd::from_raw_fd(fd));
                            }
                        }
                    }
                }
                cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
            }
        }

        if marker[0] == HANDOVER_MARKER_DONE {
            return Ok(None);
        }
        if marker[0] != HANDOVER_MARKER_FD {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unexpected handover marker byte: {}", marker[0]),
            ));
        }

        let owned_fd = received_fds.into_iter().next().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "handover message missing SCM_RIGHTS fd",
            )
        })?;

        let mut len_buf = [0u8; 4];
        stream.read_exact(&mut len_buf)?;
        let len = u32::from_be_bytes(len_buf) as usize;
        if len > MAX_HANDOVER_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "handover metadata exceeds max frame size",
            ));
        }
        let mut json_buf = vec![0u8; len];
        stream.read_exact(&mut json_buf)?;
        let meta: HandoverPtyMeta = serde_json::from_slice(&json_buf)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok(Some((owned_fd, meta)))
    }

    /// Sends a batch of `(RawFd, HandoverPtyMeta)` entries followed by the done sentinel.
    pub fn send_pty_batch(
        stream: &mut UnixStream,
        items: &[(RawFd, HandoverPtyMeta)],
    ) -> io::Result<usize> {
        for (fd, meta) in items {
            send_pty_fd(stream, *fd, meta)?;
        }
        send_handover_done(stream)?;
        Ok(items.len())
    }

    /// Receives all `(OwnedFd, HandoverPtyMeta)` entries until the done sentinel is read.
    pub fn recv_pty_batch(
        stream: &mut UnixStream,
    ) -> io::Result<Vec<(OwnedFd, HandoverPtyMeta)>> {
        let mut items = Vec::new();
        while let Some(item) = recv_pty_fd(stream)? {
            items.push(item);
        }
        Ok(items)
    }
}

#[cfg(unix)]
pub use unix_impl::{
    recv_pty_batch, recv_pty_fd, send_handover_done, send_pty_batch, send_pty_fd,
};

/// Non-Unix stub: `SCM_RIGHTS` file-descriptor passing is Unix-only.
#[cfg(not(unix))]
pub fn fd_handover_supported() -> bool {
    false
}

/// Returns whether this platform supports `SCM_RIGHTS` PTY FD handover.
#[cfg(unix)]
pub fn fd_handover_supported() -> bool {
    true
}

#[cfg(not(unix))]
pub fn send_pty_fd_unsupported() -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "SCM_RIGHTS PTY FD handover is only supported on Unix platforms",
    ))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::net::UnixStream;
    use std::thread;

    fn sample_meta(session_id: &str, pane_id: &str) -> HandoverPtyMeta {
        HandoverPtyMeta {
            session_id: session_id.to_string(),
            pane_id: pane_id.to_string(),
            incarnation_id: "inc-01".to_string(),
            pid: Some(4242),
            pid_start_identity: Some(987_654_321),
            cols: 120,
            rows: 36,
            created_at_ms: 1_700_000_000_000,
            cwd: Some("/workspace/terminalx".to_string()),
            title: Some("zsh".to_string()),
            snapshot_ansi: "\x1b[32mready$\x1b[0m ".to_string(),
            scrollback_ansi: "previous line\r\n".to_string(),
            rehydrate_sequences: "\x1b[?2004h".to_string(),
            utf8_carry: vec![0xE2, 0x82],
            output_sequence: 77,
        }
    }

    fn make_pipe() -> (File, File) {
        let mut fds = [-1 as libc::c_int; 2];
        // SAFETY: fds points to a 2-element array for pipe().
        let rc = unsafe { libc::pipe(fds.as_mut_ptr()) };
        assert_eq!(rc, 0, "pipe() failed");
        // SAFETY: fds[0] and fds[1] are newly created valid pipe descriptors.
        unsafe {
            (
                File::from(OwnedFd::from_raw_fd(fds[0])),
                File::from(OwnedFd::from_raw_fd(fds[1])),
            )
        }
    }

    #[test]
    fn scm_rights_roundtrip_transfers_live_pipe_fd_and_sets_cloexec() {
        assert!(fd_handover_supported());
        let (mut tx, mut rx) = UnixStream::pair().expect("UnixStream::pair");
        let (pipe_reader, mut pipe_writer) = make_pipe();
        let meta = sample_meta("sess-alpha", "pane-term-1");

        let expected_meta = meta.clone();
        let sender = thread::spawn(move || {
            send_pty_fd(&mut tx, pipe_reader.as_raw_fd(), &meta).expect("send_pty_fd");
            send_handover_done(&mut tx).expect("send_handover_done");
            drop(pipe_reader);
        });

        let (received_fd, received_meta) = recv_pty_fd(&mut rx)
            .expect("recv_pty_fd")
            .expect("expected Some((fd, meta))");
        assert_eq!(received_meta, expected_meta);

        // Verify FD_CLOEXEC was applied on the received descriptor.
        // SAFETY: received_fd is a valid open descriptor.
        let flags = unsafe { libc::fcntl(received_fd.as_raw_fd(), libc::F_GETFD) };
        assert!(flags >= 0 && (flags & libc::FD_CLOEXEC) != 0);

        // End-of-handover sentinel returns Ok(None).
        assert!(recv_pty_fd(&mut rx).expect("recv done").is_none());
        sender.join().expect("sender thread");

        // Prove the transferred FD points to the live kernel pipe even after sender dropped its copy.
        pipe_writer.write_all(b"live-pty-bytes").expect("write pipe");
        drop(pipe_writer);

        let mut received_file = File::from(received_fd);
        let mut buf = String::new();
        received_file.read_to_string(&mut buf).expect("read transferred fd");
        assert_eq!(buf, "live-pty-bytes");
    }

    #[test]
    fn scm_rights_batch_roundtrip_transfers_multiple_fds() {
        let (mut tx, mut rx) = UnixStream::pair().expect("UnixStream::pair");
        let (r1, mut w1) = make_pipe();
        let (r2, mut w2) = make_pipe();

        let m1 = sample_meta("sess-1", "pane-1");
        let m2 = sample_meta("sess-2", "pane-2");

        let sender = thread::spawn(move || {
            let items = [(r1.as_raw_fd(), m1), (r2.as_raw_fd(), m2)];
            let sent = send_pty_batch(&mut tx, &items).expect("send_pty_batch");
            assert_eq!(sent, 2);
            drop(r1);
            drop(r2);
        });

        let received = recv_pty_batch(&mut rx).expect("recv_pty_batch");
        sender.join().expect("sender thread");
        assert_eq!(received.len(), 2);

        w1.write_all(b"first-pty").expect("write w1");
        w2.write_all(b"second-pty").expect("write w2");
        drop(w1);
        drop(w2);

        let mut iter = received.into_iter();
        let (fd1, meta1) = iter.next().unwrap();
        let (fd2, meta2) = iter.next().unwrap();
        assert_eq!(meta1.session_id, "sess-1");
        assert_eq!(meta2.session_id, "sess-2");

        let mut s1 = String::new();
        let mut s2 = String::new();
        File::from(fd1).read_to_string(&mut s1).unwrap();
        File::from(fd2).read_to_string(&mut s2).unwrap();
        assert_eq!(s1, "first-pty");
        assert_eq!(s2, "second-pty");
    }

    #[test]
    fn recv_rejects_eof_bad_marker_and_missing_scm_rights() {
        // 1. EOF before done marker
        let (tx, mut rx) = UnixStream::pair().unwrap();
        drop(tx);
        let err = recv_pty_fd(&mut rx).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);

        // 2. Invalid marker byte
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        tx.write_all(&[99u8]).unwrap();
        let err = recv_pty_fd(&mut rx).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);

        // 3. Marker 1 without SCM_RIGHTS ancillary FD
        let (mut tx, mut rx) = UnixStream::pair().unwrap();
        tx.write_all(&[HANDOVER_MARKER_FD]).unwrap();
        let err = recv_pty_fd(&mut rx).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn send_rejects_oversized_metadata() {
        let (mut tx, _rx) = UnixStream::pair().unwrap();
        let (pipe_reader, _pipe_writer) = make_pipe();
        let mut meta = sample_meta("sess-big", "pane-big");
        meta.snapshot_ansi = "x".repeat(MAX_HANDOVER_FRAME_BYTES + 128);
        let err = send_pty_fd(&mut tx, pipe_reader.as_raw_fd(), &meta).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
    }
}
