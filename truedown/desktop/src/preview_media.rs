//! Translate decoder ranges into bounded, versioned reads over the private core pipe.
use crate::{bridge::Request, core::Core, windows::Windows};
use base64::{engine::general_purpose::STANDARD, Engine};
use std::sync::Arc;
use tauri::{http, Manager, UriSchemeContext, UriSchemeResponder};

const BLOCK: u64 = 512 * 1024;

#[derive(serde::Deserialize)]
struct Chunk {
    offset: u64,
    size: u64,
    mime: String,
    version: String,
    data: String,
}

fn range(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
    let last = size.checked_sub(1)?;
    let (start, end) = header
        .unwrap_or("bytes=0-")
        .strip_prefix("bytes=")?
        .split_once('-')?;
    let (start, end) = if start.is_empty() {
        let count: u64 = end.parse().ok()?;
        (size.saturating_sub(count), last)
    } else {
        (
            start.parse().ok()?,
            if end.is_empty() {
                last
            } else {
                last.min(end.parse().ok()?)
            },
        )
    };
    // Stop at the next block boundary. The decoder can request the next range.
    (start <= end).then(|| (start, end.min(start | (BLOCK - 1))))
}

pub fn serve(
    ctx: UriSchemeContext<'_, tauri::Wry>,
    req: http::Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    if ctx.webview_label() != "task-preview"
        || req.uri().query().is_some()
        || !matches!(*req.method(), http::Method::GET | http::Method::HEAD)
    {
        responder.respond(error(403));
        return;
    }
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        responder.respond(read(&app, req).await.unwrap_or_else(|| error(404)));
    });
}

fn error(status: u16) -> http::Response<Vec<u8>> {
    http::Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .body(Vec::new())
        .unwrap()
}

async fn read(
    app: &tauri::AppHandle,
    req: http::Request<Vec<u8>>,
) -> Option<http::Response<Vec<u8>>> {
    let mut parts = req.uri().path().strip_prefix('/')?.split('-');
    let id: u64 = parts.next()?.parse().ok()?;
    let revision: u64 = parts.next()?.parse().ok()?;
    let size: u64 = parts.next()?.parse().ok()?;
    let version = parts.next()?;
    if parts.next().is_some()
        || size == 0
        || size >= 1 << 53
        || version.len() != 64
        || !version.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let state = app.try_state::<Windows>()?;
    let current = || {
        state
            .task_preview
            .lock()
            .unwrap()
            .matches_media(id, revision)
    };
    if !current() {
        return None;
    }
    let header = req.headers().get("range");
    let Some((start, end)) = range(header.map(|s| s.to_str().unwrap_or("")), size) else {
        let mut response = error(416);
        response
            .headers_mut()
            .insert("Content-Range", format!("bytes */{size}").parse().ok()?);
        return Some(response);
    };
    let offset = start / BLOCK * BLOCK;
    let bridge = app.state::<Arc<Core>>().connect().await.ok()?;
    let path = format!("/tasks/preview?id={id}&offset={offset}&version={version}");
    let response = bridge.request(Request::new("GET", &path)).await.ok()?;
    if response.status != 200 || !current() {
        return None;
    }
    let chunk: Chunk = serde_json::from_str(&response.body).ok()?;
    if chunk.size != size
        || chunk.version != version
        || chunk.offset != offset
        || !matches!(chunk.mime.split_once('/')?.0, "audio" | "video")
        || chunk.data.len() > 700_000
    {
        return None;
    }
    let data = STANDARD.decode(chunk.data).ok()?;
    if data.len() as u64 != BLOCK.min(size - offset) {
        return None;
    }
    let head = req.method() == http::Method::HEAD;
    let mut result = http::Response::builder()
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Type", chunk.mime)
        .header("Accept-Ranges", "bytes");
    if header.is_some() || (!head && end + 1 < size) {
        result = result
            .status(206)
            .header("Content-Range", format!("bytes {start}-{end}/{size}"));
    }
    let length = if head && header.is_none() {
        size
    } else {
        end - start + 1
    };
    let body = if head {
        Vec::new()
    } else {
        data[(start - offset) as usize..=(end - offset) as usize].to_vec()
    };
    result.header("Content-Length", length).body(body).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_media_ranges_are_bounded_and_seekable() {
        let size = 80 * 1024 * 1024;
        assert_eq!(range(None, size), Some((0, BLOCK - 1)));
        assert_eq!(range(Some("bytes=0-1"), size), Some((0, 1)));
        assert_eq!(
            range(Some("bytes=70000000-70000127"), size),
            Some((70_000_000, 70_000_127))
        );
        assert_eq!(
            range(Some("bytes=524287-"), size),
            Some((BLOCK - 1, BLOCK - 1))
        );
        assert_eq!(range(Some("bytes=-20"), size), Some((size - 20, size - 1)));
        for header in [
            "bytes=5-2",
            "bytes=-0",
            "bytes=99999999-",
            "bytes=0-5,7-9",
            "invalid",
        ] {
            assert_eq!(range(Some(header), size), None);
        }
    }
}
