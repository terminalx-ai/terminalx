//! A server that closes a connection right after its answer must not end the
//! app. macOS then refuses to reset the socket's timeouts, on which ureq 2.12.1
//! panics as published; `src-tauri/vendor/ureq` does not (patches/README.md).
//! Other systems do not refuse, and pass with either.

use std::cell::RefCell;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::mpsc;
use std::time::Duration;

thread_local! {
    /// Runs once, on the thread of the request, when ureq has the answer and
    /// is about to give the connection back.
    static ANSWERED: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
}

/// ureq logs a line between setting the timeouts and resetting them. That is
/// the moment the server has to close in, so it is waited for, not hoped for.
struct AtAnswer;

impl log::Log for AtAnswer {
    fn enabled(&self, _: &log::Metadata) -> bool { true }
    fn log(&self, record: &log::Record) {
        let line = record.args().to_string();
        if line.starts_with("zero-length body returning stream") || line.starts_with("Body entirely buffered") {
            if let Some(close) = ANSWERED.with(|slot| slot.borrow_mut().take()) { close(); }
        }
    }
    fn flush(&self) {}
}

/// The answer to a request whose body the server leaves unread and whose
/// connection it closes while ureq handles that answer.
fn answer_of_a_server_that_closes(body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let (close, told) = mpsc::channel::<()>();
    let (closed, gone) = mpsc::channel::<()>();
    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let (mut head, mut byte) = (Vec::new(), [0_u8]);
        while !head.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        let response = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n{body}", body.len());
        stream.write_all(response.as_bytes()).unwrap();
        told.recv_timeout(Duration::from_secs(60)).expect("ureq no longer logs the line this test waits for");
        drop(stream);
        closed.send(()).unwrap();
    });
    ANSWERED.with(|slot| *slot.borrow_mut() = Some(Box::new(move || {
        close.send(()).unwrap();
        gone.recv().unwrap();
        // The reset crosses the loopback interface.
        std::thread::sleep(Duration::from_millis(20));
    })));
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(60)).build();
    let answer = agent.post(&url).send_string("{}").unwrap().into_string().unwrap();
    server.join().unwrap();
    answer
}

#[test]
fn a_server_that_closes_early_still_gets_its_answer_heard() {
    log::set_logger(&AtAnswer).unwrap();
    log::set_max_level(log::LevelFilter::Debug);
    for _ in 0..10 {
        for body in ["", r#"{"status":"ok"}"#] {
            assert_eq!(answer_of_a_server_that_closes(body), body);
        }
    }
}
