use tauri::{Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;

#[derive(Default)]
pub struct Clipboard {
    pending: std::sync::Mutex<Option<Vec<String>>>,
    hint: std::sync::Mutex<HintState>,
}

#[derive(Clone, Copy, Default, serde::Serialize)]
pub struct Hint {
    revision: u32,
    count: usize,
}

#[derive(Default)]
struct HintState {
    source: Option<u64>,
    value: Hint,
}

impl HintState {
    fn observe(&mut self, source: u64, count: usize, consumed: bool) -> Hint {
        if self.source != Some(source) {
            self.source = Some(source);
            self.value.revision = self.value.revision.wrapping_add(1);
            self.value.count = count;
        }
        if consumed {
            self.value.count = 0;
        }
        self.value
    }
}

#[cfg(windows)]
fn sequence() -> Option<u64> {
    let value = unsafe { windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber() };
    (value != 0).then_some(u64::from(value))
}

#[cfg(not(windows))]
fn sequence() -> Option<u64> {
    None
}

fn source_id(sequence: Option<u64>, links: &[String]) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    sequence.unwrap_or_else(|| {
        let mut hasher = DefaultHasher::new();
        links.hash(&mut hasher);
        hasher.finish()
    })
}

fn foreground(window: &WebviewWindow) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        window
            .hwnd()
            .is_ok_and(|handle| unsafe { GetForegroundWindow() == handle.0 })
    }
    #[cfg(not(windows))]
    window.is_focused().unwrap_or(false)
}

// Never expose clipboard text, URLs or fingerprints to the main document.
#[tauri::command]
pub async fn task_clipboard_hint(window: WebviewWindow) -> Result<Option<Hint>, String> {
    if window.label() != "main" {
        return Err("Link suggestions belong to the main window".into());
    }
    let app = window.app_handle();
    if app.state::<crate::windows::Windows>().suppress
        || !window.is_visible().unwrap_or(false)
        || !foreground(&window)
    {
        return Ok(None);
    }
    let clipboard = app.state::<Clipboard>();
    let before = sequence();
    if let Some(id) = before {
        let state = clipboard.hint.lock().unwrap();
        if state.source == Some(id) {
            return Ok(Some(state.value));
        }
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::{
            DataExchange::IsClipboardFormatAvailable, Ole::CF_UNICODETEXT,
        };
        if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT.into()) } == 0 {
            return Ok(None);
        }
    }
    let Ok(text) = app.clipboard().read_text() else {
        return Ok(None);
    };
    let links = parse(&text);
    if before != sequence() || !foreground(&window) {
        return Ok(None);
    }
    let value =
        clipboard
            .hint
            .lock()
            .unwrap()
            .observe(source_id(before, &links), links.len(), false);
    Ok(Some(value))
}

fn parse(text: &str) -> Vec<String> {
    if text.len() > 65536 {
        return Vec::new();
    }
    let mut links = Vec::new();
    let standalone: std::collections::HashSet<&str> = text.lines().map(str::trim).collect();
    for token in text
        .split(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '<' | '>'
                        | '"'
                        | '`'
                        | '\u{3002}'
                        | '\u{ff0c}'
                        | '\u{ff1b}'
                        | '\u{201c}'
                        | '\u{201d}'
                )
        })
        .take(20000)
    {
        let lower = token.to_ascii_lowercase();
        let Some(start) = ["https://", "http://", "magnet:?"]
            .iter()
            .filter_map(|scheme| lower.find(scheme))
            .min()
        else {
            continue;
        };
        let mut token = &token[start..];
        if !standalone.contains(token) {
            token = token.trim_end_matches(['.', ',', ';', '!', '\'', '\u{2019}']);
            for (open, close) in [('(', ')'), ('[', ']'), ('{', '}')] {
                let mut excess = token
                    .matches(close)
                    .count()
                    .saturating_sub(token.matches(open).count());
                while excess > 0 && token.ends_with(close) {
                    token = &token[..token.len() - 1];
                    excess -= 1;
                }
            }
        }
        let Ok(url) = tauri::Url::parse(token) else {
            continue;
        };
        let valid = match url.scheme() {
            "http" | "https" => url.host_str().is_some(),
            "magnet" => url.query_pairs().any(|(key, value)| {
                key == "xt"
                    && (value.to_ascii_lowercase().starts_with("urn:btih:")
                        || value.to_ascii_lowercase().starts_with("urn:btmh:"))
            }),
            _ => false,
        };
        if valid && url.username().is_empty() && url.password().is_none() {
            let value = url.to_string();
            if !links.contains(&value) {
                links.push(value);
                if links.len() >= 5000 {
                    break;
                }
            }
        }
    }
    links
}

pub fn capture(app: &tauri::AppHandle) {
    let links = if app.state::<crate::windows::Windows>().suppress
        || app
            .state::<crate::drops::Drops>()
            .pending
            .lock()
            .unwrap()
            .is_some()
    {
        Vec::new()
    } else {
        let before = sequence();
        let links = app
            .clipboard()
            .read_text()
            .ok()
            .map(|text| parse(&text))
            .unwrap_or_default();
        if !links.is_empty() && before == sequence() {
            app.state::<Clipboard>().hint.lock().unwrap().observe(
                source_id(before, &links),
                links.len(),
                true,
            );
        }
        links
    };
    *app.state::<Clipboard>().pending.lock().unwrap() = Some(links);
}

#[tauri::command]
pub fn take_task_clipboard(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<Vec<String>, String> {
    if window.label() != "new-task" {
        return Err("Clipboard tasks belong to the new download form".into());
    }
    Ok(app
        .state::<Clipboard>()
        .pending
        .lock()
        .unwrap()
        .take()
        .unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hint_exposes_only_count_and_revision_and_consumes_one_copy() {
        let mut state = HintState::default();
        let first = state.observe(5923, 2, false);
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::json!({"revision":1,"count":2})
        );
        assert_eq!(state.observe(5923, 2, true).count, 0);
        assert_eq!(state.observe(5923, 2, false).count, 0);
        let next = state.observe(5924, 2, false);
        assert_eq!((next.revision, next.count), (2, 2));
        assert_eq!(state.observe(5925, 0, false).count, 0);
    }
    #[test]
    fn only_download_links_leave_the_native_clipboard() {
        assert_eq!(parse("private notes https://example.test/a https://example.test/a\nfile:///secret https://user:pass@example.test/ javascript:alert(1)"), vec!["https://example.test/a"]);
        assert_eq!(parse("magnet:?xt=urn:btih:abc").len(), 1);
        assert!(parse("magnet:?dn=abc").is_empty());
        assert!(parse(&"x".repeat(65537)).is_empty());
        assert_eq!(
            parse("https://example.test/download?token=abc!\nhttps://example.test/a)"),
            vec![
                "https://example.test/download?token=abc!",
                "https://example.test/a)"
            ]
        );
        assert_eq!(parse("[download](https://example.test/a_(b)) \u{94fe}\u{63a5}\u{ff1a}https://mega.nz/file/id#key\u{3002}"), vec!["https://example.test/a_(b)", "https://mega.nz/file/id#key"]);
        assert_eq!(
            parse("https://mega.nz/#!id!key https://mega.nz/#F!folder!key"),
            vec!["https://mega.nz/#!id!key", "https://mega.nz/#F!folder!key"]
        );
    }
}
