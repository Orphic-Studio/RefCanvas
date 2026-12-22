//! `refasset://` serves registered assets and thumbnails to the main window by id.

use crate::{store::Store, thumbs::{self, Gate}};
use tauri::http::{header, Request, Response, StatusCode};

/// Cap for open-ended ranges, so that a video does not load whole into memory.
const CHUNK: u64 = 2 * 1024 * 1024;

type Resp = Response<Vec<u8>>;

fn status(code: StatusCode) -> Resp {
    Response::builder().status(code).body(Vec::new()).unwrap()
}

/// Parse a single `bytes=` range into inclusive (start, end). Err means unsatisfiable.
pub fn parse_range(h: &str, len: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = h.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    if a.is_empty() {
        let n: u64 = b.trim().parse().ok()?;
        if n == 0 || len == 0 {
            return Some(Err(()));
        }
        return Some(Ok((len.saturating_sub(n), len - 1)));
    }
    let start: u64 = a.trim().parse().ok()?;
    if start >= len {
        return Some(Err(()));
    }
    let end = match b.trim() {
        "" => (start + CHUNK - 1).min(len - 1),
        s => s.parse::<u64>().ok()?.min(len - 1),
    };
    if end < start {
        return None;
    }
    Some(Ok((start, end)))
}

pub fn handle(store: &Store, gate: &Gate, req: &Request<Vec<u8>>) -> Resp {
    let origin = req.headers().get(header::ORIGIN).and_then(|v| v.to_str().ok()).unwrap_or("");
    let mut resp = route(store, gate, req);
    let h = resp.headers_mut();
    // Only the app's own pages may read the bytes from script.
    if matches!(origin, "http://tauri.localhost" | "https://tauri.localhost" | "http://127.0.0.1:1420") {
        h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.parse().unwrap());
        h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, "range".parse().unwrap());
        h.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, "content-range, content-length".parse().unwrap());
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::CONTENT_SECURITY_POLICY, "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox".parse().unwrap());
    resp
}

fn route(store: &Store, gate: &Gate, req: &Request<Vec<u8>>) -> Resp {
    if req.method() == "OPTIONS" {
        return status(StatusCode::NO_CONTENT);
    }
    let mut parts = req.uri().path().trim_matches('/').split('/');
    match (parts.next(), parts.next()) {
        (Some("thumb"), Some(id)) => match thumbs::get_or_make(store, gate, id) {
            Some(b) => {
                let mime = if b.starts_with(&[0xFF, 0xD8]) { "image/jpeg" } else { "image/png" };
                Response::builder()
                    .header(header::CONTENT_TYPE, mime)
                    .header(header::CACHE_CONTROL, "private, max-age=86400")
                    .body(b.to_vec())
                    .unwrap()
            }
            None => status(StatusCode::NOT_FOUND),
        },
        (Some("asset"), Some(id)) => asset(store, id, req),
        _ => status(StatusCode::NOT_FOUND),
    }
}

fn asset(store: &Store, id: &str, req: &Request<Vec<u8>>) -> Resp {
    // The lock is held only while opening: the handle stays valid if the canvas is re-saved.
    let (mut src, mime) = {
        let g = store.inner.read().unwrap();
        let Some(a) = g.assets.get(id) else { return status(StatusCode::NOT_FOUND) };
        match g.open(a) {
            Ok(s) => (s, a.mime.clone()),
            Err(_) => return status(StatusCode::NOT_FOUND),
        }
    };
    let total = src.len;
    let range = req.headers().get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(|h| parse_range(h, total));
    let b = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-store");
    match range {
        Some(Err(())) => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{total}"))
            .body(Vec::new())
            .unwrap(),
        Some(Ok((s, e))) => match src.read_range(s, e - s + 1) {
            Ok(buf) => b
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_RANGE, format!("bytes {s}-{e}/{total}"))
                .header(header::CONTENT_LENGTH, buf.len())
                .body(buf)
                .unwrap(),
            Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
        },
        None => match src.read_range(0, total) {
            Ok(buf) => b.header(header::CONTENT_LENGTH, buf.len()).body(buf).unwrap(),
            Err(_) => status(StatusCode::INTERNAL_SERVER_ERROR),
        },
    }
}
