//! "Continue with ChatGPT": the two native pieces of OpenAI's sign-in for open-source tools
//! (src/lib/chatgpt-plan/protocol.ts has the rest, and why).
//!
//! 1. A one-shot listener on 127.0.0.1 for the browser's redirect back (`/auth/callback`). OpenAI's guide
//!    requires a loopback HTTP redirect on 127.0.0.1, started before the browser opens; the webview cannot
//!    listen on a socket, so Rust does it. It answers one request on that path with a short "you can
//!    close this tab" page and hands the query string to the webview, which checks the state and
//!    exchanges the code. Nothing else is served, nothing is written to disk.
//! 2. Opening the sign-in page in the system browser. The app has no opener or shell capability, and gets
//!    none: this command opens only an `https://auth.openai.com/api/accounts/authorize?` address made of
//!    URL-safe characters, so a webview that someone else controlled still could not open anything else.
//!
//! One sign-in at a time. `chatgpt_signin_cancel` (or a timeout) drops the listener.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const AUTHORIZE_PREFIX: &str = "https://auth.openai.com/api/accounts/authorize?";
pub const CALLBACK_PATH: &str = "/auth/callback";

static LISTENER: Mutex<Option<TcpListener>> = Mutex::new(None);
static CANCELLED: AtomicBool = AtomicBool::new(false);

const DONE_PAGE: &str = "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>Signed in</title></head>\
<body style=\"font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1b2440\">\
<h1 style=\"font-size:1.4rem\">You're signed in to ChatGPT.</h1><p>You can close this tab and go back to the app.</p></body></html>";

/// Bind the listener before the browser opens. `port` 0 lets the OS pick (a later sign-in may use any
/// port; the first must use 1455). Returns the port bound.
#[tauri::command]
pub fn chatgpt_signin_listen(port: u16) -> Result<u16, String> {
    let listener = bind(port)?;
    let bound = listener.local_addr().map_err(|e| e.to_string())?.port();
    CANCELLED.store(false, Ordering::SeqCst);
    *LISTENER.lock().map_err(|_| "BUSY".to_string())? = Some(listener);
    Ok(bound)
}

/// Open the sign-in page in the system browser. Refuses any other address.
#[tauri::command]
pub fn chatgpt_signin_open(url: String) -> Result<(), String> {
    if !authorize_url_ok(&url) {
        return Err("NOT_ALLOWED".into());
    }
    open_in_browser(&url)
}

/// Wait for the browser to come back. Returns the callback's query string (without the "?").
/// Errors: "CANCELLED", "TIMEOUT", "NOT_LISTENING".
#[tauri::command]
pub async fn chatgpt_signin_wait(timeout_secs: u64) -> Result<String, String> {
    let listener = LISTENER.lock().map_err(|_| "BUSY".to_string())?.take().ok_or("NOT_LISTENING")?;
    tauri::async_runtime::spawn_blocking(move || wait_for_callback(&listener, Duration::from_secs(timeout_secs.clamp(10, 900)), &CANCELLED))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn chatgpt_signin_cancel() {
    CANCELLED.store(true, Ordering::SeqCst);
    if let Ok(mut l) = LISTENER.lock() {
        *l = None;
    }
}

fn bind(port: u16) -> Result<TcpListener, String> {
    TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AddrInUse { "PORT_IN_USE".to_string() } else { e.to_string() }
    })
}

/// Only OpenAI's authorize endpoint, only URL-safe characters (so no quoting trick reaches the OS opener).
pub fn authorize_url_ok(url: &str) -> bool {
    url.starts_with(AUTHORIZE_PREFIX)
        && url.len() < 8192
        && url.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._~%:/?&=+".contains(&b))
}

#[cfg(windows)]
fn open_in_browser(url: &str) -> Result<(), String> {
    // rundll32 passes the address to the default browser without a shell, so "&" stays part of it.
    std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
fn open_in_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("open").arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_in_browser(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open").arg(url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// The query string of a `GET /auth/callback?...` request line, or None for any other request.
pub fn callback_query(request: &str) -> Option<String> {
    let line = request.lines().next()?;
    let mut parts = line.split(' ');
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    (path == CALLBACK_PATH && !query.is_empty()).then(|| query.to_string())
}

fn respond(stream: &mut TcpStream, status: &str, body: &str) {
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

pub fn wait_for_callback(listener: &TcpListener, timeout: Duration, cancelled: &AtomicBool) -> Result<String, String> {
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let deadline = Instant::now() + timeout;
    loop {
        if cancelled.load(Ordering::SeqCst) {
            return Err("CANCELLED".into());
        }
        if Instant::now() >= deadline {
            return Err("TIMEOUT".into());
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buf = vec![0u8; 8192];
                let mut len = 0;
                // Read up to the end of the request line; the rest of the headers don't matter.
                while len < buf.len() {
                    match stream.read(&mut buf[len..]) {
                        Ok(0) => break,
                        Ok(n) => {
                            len += n;
                            if buf[..len].windows(2).any(|w| w == b"\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let request = String::from_utf8_lossy(&buf[..len]);
                match callback_query(&request) {
                    Some(q) => {
                        respond(&mut stream, "200 OK", DONE_PAGE);
                        return Ok(q);
                    }
                    // A favicon request or anything else: answer 404 and keep waiting.
                    None => respond(&mut stream, "404 Not Found", ""),
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(100)),
            Err(e) => return Err(e.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_authorize_endpoint_opens() {
        assert!(authorize_url_ok("https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&scope=openid%20email"));
        assert!(!authorize_url_ok("https://auth.openai.com.evil.test/api/accounts/authorize?x=1"));
        assert!(!authorize_url_ok("https://example.com/?https://auth.openai.com/api/accounts/authorize?"));
        assert!(!authorize_url_ok("https://auth.openai.com/api/accounts/authorize?a=\"&calc"));
        assert!(!authorize_url_ok("https://auth.openai.com/api/accounts/authorize?a=b c"));
        assert!(!authorize_url_ok("file:///etc/passwd"));
    }

    #[test]
    fn reads_only_the_callback_path() {
        assert_eq!(callback_query("GET /auth/callback?code=a&state=b HTTP/1.1\r\nHost: x\r\n").as_deref(), Some("code=a&state=b"));
        assert_eq!(callback_query("GET /callback?code=a HTTP/1.1\r\n"), None);
        assert_eq!(callback_query("GET /favicon.ico HTTP/1.1\r\n"), None);
        assert_eq!(callback_query("POST /auth/callback?code=a HTTP/1.1\r\n"), None);
        assert_eq!(callback_query("GET /auth/callback HTTP/1.1\r\n"), None);
    }

    #[test]
    fn answers_the_browser_and_returns_the_query() {
        let listener = bind(0).unwrap();
        let port = listener.local_addr().unwrap().port();
        let client = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            let mut fav = TcpStream::connect(("127.0.0.1", port)).unwrap();
            fav.write_all(b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
            let mut s = String::new();
            fav.read_to_string(&mut s).unwrap();
            assert!(s.starts_with("HTTP/1.1 404"));
            let mut ok = TcpStream::connect(("127.0.0.1", port)).unwrap();
            ok.write_all(b"GET /auth/callback?code=c1&state=s1&client_id=oaiapp_x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n").unwrap();
            let mut s = String::new();
            ok.read_to_string(&mut s).unwrap();
            assert!(s.starts_with("HTTP/1.1 200"));
            assert!(s.contains("You're signed in"));
        });
        let never = AtomicBool::new(false);
        let q = wait_for_callback(&listener, Duration::from_secs(5), &never).unwrap();
        assert_eq!(q, "code=c1&state=s1&client_id=oaiapp_x");
        client.join().unwrap();
    }

    #[test]
    fn stops_on_cancel_and_on_timeout() {
        let listener = bind(0).unwrap();
        let cancelled = AtomicBool::new(true);
        assert_eq!(wait_for_callback(&listener, Duration::from_secs(5), &cancelled).unwrap_err(), "CANCELLED");
        let never = AtomicBool::new(false);
        assert_eq!(wait_for_callback(&listener, Duration::from_millis(200), &never).unwrap_err(), "TIMEOUT");
    }

    #[test]
    fn a_taken_port_says_so() {
        let first = bind(0).unwrap();
        let port = first.local_addr().unwrap().port();
        assert_eq!(bind(port).unwrap_err(), "PORT_IN_USE");
    }
}
