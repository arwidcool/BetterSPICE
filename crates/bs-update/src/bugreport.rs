//! Help > Report a problem > Send, from the desktop app: one HTTPS POST of the report the user saw in the dialog to the
//! report Worker (web/report/worker.js, docs/REPORTS.md). Nothing calls this but that button.
//!
//! The body is the JSON the dialog built (ui/src/shell/reportSend.ts); it is passed on as it is, after a size check. The
//! request carries the program name and version (`BetterSPICE/<version>`), `x-bspice: 1` and the JSON type: no token, no
//! cookie, no identifier. BS_REPORT_URL replaces the Worker address for tests, and only with a loopback http address,
//! like BS_UPDATE_API.
use std::time::Duration;

/// The report Worker.
pub const REPORT_URL: &str = "https://report.bspicesim.com";
/// The Worker refuses more (MAX_REPORT_BYTES in web/report/wrangler.jsonc).
pub const MAX_BODY: usize = 6_000_000;
/// The Worker's answer is cut to this many bytes (its answers are a few hundred).
const MAX_ANSWER: u64 = 16_384;

/// The address reports go to: REPORT_URL, or BS_REPORT_URL when that is a loopback http address.
pub fn report_base() -> String {
    match std::env::var("BS_REPORT_URL") {
        Ok(v) if crate::net::is_local(&v) => v.trim_end_matches('/').to_string(),
        _ => REPORT_URL.to_string(),
    }
}

/// POST `body` to `<base>/api/report`. Ok((status, answer text)) for any HTTP answer, the Worker's error message
/// included; Err when no answer came (offline, DNS, TLS, timeout) or the body is not a report.
pub fn send(base: &str, body: &str, version: &str) -> Result<(u16, String), String> {
    if body.len() > MAX_BODY {
        return Err(format!("The report is {} bytes, more than the {MAX_BODY} the report service takes. Leave out a picture or the circuit.", body.len()));
    }
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) if v.get("v").and_then(|x| x.as_u64()) == Some(1) && v.get("description").map(|d| d.is_string()).unwrap_or(false) => {}
        _ => return Err("This is not a report the dialog made.".into()),
    }
    let url = format!("{}/api/report", base.trim_end_matches('/'));
    let a = crate::net::plain_agent(&url, Duration::from_secs(60));
    let ua = format!("BetterSPICE/{version}");
    let r = a
        .post(&url)
        .header("User-Agent", &ua)
        .header("x-bspice", "1")
        .header("Content-Type", "application/json")
        .send(body.as_bytes())
        .map_err(|e| format!("No answer from the report service ({e}). Check the internet connection, or use Copy and open an issue."))?;
    let status = r.status().as_u16();
    let mut text = String::new();
    let _ = std::io::Read::read_to_string(&mut std::io::Read::take(r.into_body().into_reader(), MAX_ANSWER), &mut text);
    Ok((status, text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;

    /// One request read off a local socket: (request line, headers lower-cased, body), answered with `answer`.
    fn serve_once(answer: &'static str) -> (String, std::thread::JoinHandle<(String, Vec<(String, String)>, String)>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let h = std::thread::spawn(move || {
            let (s, _) = l.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            let mut headers = vec![];
            let mut len = 0usize;
            loop {
                let mut h = String::new();
                r.read_line(&mut h).unwrap();
                let h = h.trim_end().to_string();
                if h.is_empty() {
                    break;
                }
                let (k, v) = h.split_once(':').unwrap();
                let (k, v) = (k.trim().to_ascii_lowercase(), v.trim().to_string());
                if k == "content-length" {
                    len = v.parse().unwrap();
                }
                headers.push((k, v));
            }
            let mut body = vec![0u8; len];
            r.read_exact(&mut body).unwrap();
            let mut s = s;
            write!(s, "HTTP/1.1 {answer}").unwrap();
            (line.trim_end().to_string(), headers, String::from_utf8(body).unwrap())
        });
        (base, h)
    }

    #[test]
    fn the_report_goes_as_it_is_with_the_app_marks_and_no_identifier() {
        let (base, h) = serve_once("201 Created\r\ncontent-type: application/json\r\ncontent-length: 19\r\nconnection: close\r\n\r\n{\"id\":\"abcdefghij\"}");
        let body = r#"{"v":1,"description":"It froze","version":"1.0.0","build":"desktop app","os":"windows","diagnostics":"d"}"#;
        let (status, text) = send(&base, body, "1.0.0").unwrap();
        assert_eq!((status, text.as_str()), (201, r#"{"id":"abcdefghij"}"#));
        let (line, headers, got) = h.join().unwrap();
        assert_eq!(line, "POST /api/report HTTP/1.1");
        assert_eq!(got, body, "the body is passed on unchanged");
        let get = |k: &str| headers.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
        assert_eq!(get("x-bspice").as_deref(), Some("1"));
        assert_eq!(get("content-type").as_deref(), Some("application/json"));
        assert_eq!(get("user-agent").as_deref(), Some("BetterSPICE/1.0.0"));
        for k in ["authorization", "cookie", "origin"] {
            assert!(get(k).is_none(), "{k} must not be sent");
        }
    }

    #[test]
    fn a_suggestion_with_kind_and_three_big_pictures_goes_as_it_is() {
        let (base, h) = serve_once("201 Created
content-type: application/json
content-length: 19
connection: close

{\"id\":\"abcdefghij\"}");
        let pic = format!(r#"{{"type":"image/jpeg","data":"/9j/{}"}}"#, "A".repeat(1_390_000));
        let body = format!(
            r#"{{"v":1,"kind":"suggestion","description":"A Smith chart","version":"1.1.0","build":"desktop app","os":"windows","diagnostics":"","pictures":[{pic},{pic},{pic}]}}"#
        );
        assert!(body.len() > 4_000_000 && body.len() < MAX_BODY, "three shrunk pictures fit under the cap ({})", body.len());
        let (status, _) = send(&base, &body, "1.1.0").unwrap();
        assert_eq!(status, 201);
        let (_, _, got) = h.join().unwrap();
        assert_eq!(got, body, "kind and pictures are passed on unchanged");
        // a body over the cap is still refused before any request
        let big = format!(r#"{{"v":1,"description":"{}"}}"#, "x".repeat(MAX_BODY));
        assert!(send("http://127.0.0.1:1", &big, "1").unwrap_err().contains("Leave out"));
    }

    #[test]
    fn an_error_answer_comes_back_with_its_status_and_message() {
        let (base, h) = serve_once("429 Too Many Requests\r\ncontent-type: application/json\r\ncontent-length: 52\r\nconnection: close\r\n\r\n{\"error\":{\"code\":\"ip_limit\",\"message\":\"Only 10 a day\"}}");
        let body = r#"{"v":1,"description":"x","version":"1","build":"b","os":"o"}"#;
        let (status, text) = send(&base, body, "1.0.0").unwrap();
        assert_eq!(status, 429);
        assert!(text.contains("ip_limit"));
        h.join().unwrap();
    }

    #[test]
    fn no_server_too_big_or_not_a_report_is_an_error_with_a_way_out() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let e = send(&format!("http://127.0.0.1:{port}"), r#"{"v":1,"description":"x"}"#, "1").unwrap_err();
        assert!(e.contains("No answer") && e.contains("Copy"), "{e}");
        let big = format!(r#"{{"v":1,"description":"{}"}}"#, "x".repeat(MAX_BODY));
        assert!(send("http://127.0.0.1:1", &big, "1").unwrap_err().contains("Leave out"));
        assert!(send("http://127.0.0.1:1", "not json", "1").unwrap_err().contains("not a report"));
        assert!(send("http://127.0.0.1:1", r#"{"v":2,"description":"x"}"#, "1").unwrap_err().contains("not a report"));
    }

    #[test]
    fn only_a_loopback_address_replaces_the_worker() {
        // one test touches the variable: tests run in parallel threads of one process
        std::env::set_var("BS_REPORT_URL", "http://127.0.0.1:8797/");
        assert_eq!(report_base(), "http://127.0.0.1:8797");
        std::env::set_var("BS_REPORT_URL", "https://evil.example");
        assert_eq!(report_base(), REPORT_URL);
        std::env::set_var("BS_REPORT_URL", "http://127.0.0.1.evil.example");
        assert_eq!(report_base(), REPORT_URL);
        std::env::remove_var("BS_REPORT_URL");
        assert_eq!(report_base(), REPORT_URL);
    }
}
