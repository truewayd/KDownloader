//! Native IPC authorization and credential handling, separate from shell startup.
use crate::{
    bridge::{Request, Response},
    core::Core,
    startup, windows,
};
use std::sync::{atomic::Ordering, Arc};
use tauri::{Emitter, Manager, State};
use tauri_plugin_clipboard_manager::ClipboardExt;

// Keep native menu updates and tray callbacks on the UI thread. Writes are
// bounded and atomic, and do not require a healthy core connection.
#[tauri::command]
pub fn tray_settings(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    preferences: Option<crate::tray_actions::Preferences>,
) -> Result<crate::tray_actions::Snapshot, String> {
    if window.label() != "settings" {
        return Err("Tray settings are available only in settings".into());
    }
    app.state::<Arc<crate::tray_actions::TraySettings>>()
        .update(&app, preferences)
}

#[tauri::command]
pub async fn confirm_action(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    options: crate::confirmations::Options,
) -> Result<bool, String> {
    app.state::<crate::confirmations::Confirmations>()
        .show(app.clone(), window, options)
        .await
}

#[tauri::command]
pub async fn edit_action(
    window: tauri::WebviewWindow,
    action: crate::editing::Action,
) -> Result<(), String> {
    crate::editing::run(window, action).await
}

#[tauri::command]
pub async fn take_dropped_torrent(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<Option<crate::drops::Torrent>, String> {
    if window.label() != "new-task" {
        return Err("Dropped torrents are available only in the new download form".into());
    }
    // No client-supplied paths: only the native OS drop callback fills this slot.
    let state = app.state::<crate::drops::Drops>();
    let reading = state
        .reading
        .clone()
        .try_lock_owned()
        .map_err(|_| "A dropped file is still being read")?;
    let path = state.pending.lock().unwrap().take();
    match path {
        None => Ok(None),
        Some(crate::drops::Source::Links(value)) => Ok(Some(crate::drops::links(value))),
        Some(crate::drops::Source::Torrent(path)) => {
            tauri::async_runtime::spawn_blocking(move || {
                let _reading = reading;
                crate::drops::read_torrent(path)
            })
            .await
            .map_err(|error| error.to_string())?
            .map(Some)
        }
    }
}

#[tauri::command]
pub async fn drop_download_links(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    links: String,
) -> Result<(), String> {
    use tauri::Emitter;
    if window.label() != "main" || links.is_empty() || links.len() > 65536 {
        return Err("Invalid dropped links".into());
    }
    for value in links.lines() {
        let url = tauri::Url::parse(value).map_err(|_| "Invalid dropped URL")?;
        if !matches!(url.scheme(), "https" | "http" | "magnet")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("Drop HTTP(S) or Magnet links only".into());
        }
    }
    {
        let state = app.state::<crate::drops::Drops>();
        let mut pending = state.pending.lock().unwrap();
        if pending.is_some() {
            return Err("A dropped source is already pending".into());
        }
        *pending = Some(crate::drops::Source::Links(links));
    }
    windows::open_auxiliary(app.clone(), windows::Kind::NewTask).await?;
    app.emit_to("new-task", "truedown:drop-ready", ())
        .map_err(|error| error.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopState {
    owned: bool,
    protocol_version: u32,
}

#[tauri::command]
pub async fn desktop_state(core: State<'_, Arc<Core>>) -> Result<DesktopState, String> {
    let bridge = core.connect().await?;
    Ok(DesktopState {
        owned: bridge.owned,
        protocol_version: 1,
    })
}

#[tauri::command]
pub async fn core_request(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    core: State<'_, Arc<Core>>,
    request: Request,
) -> Result<Response, String> {
    request.validate()?;
    let path = request.path.split('?').next().unwrap_or("");
    if !windows::allowed(window.label(), &request.method, path) {
        return Err("This operation is unavailable in this window".into());
    }
    let preview_target = if window.label() == "task-preview" {
        let state = app.state::<windows::Windows>();
        let target = *state.task_preview.lock().unwrap();
        if !target.matches_request(&request.path) {
            return Err("Preview request does not match its current task".into());
        }
        Some(target)
    } else {
        None
    };
    if path == "/auth/token" {
        return Err("Use the native clipboard action for API credentials".into());
    }
    if path == "/settings/startup" {
        let enabled = if request.method == "POST" {
            #[derive(serde::Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Startup {
                enabled: bool,
            }
            let value: Startup =
                serde_json::from_str(&request.body).map_err(|_| "Invalid startup setting")?;
            Some(value.enabled)
        } else {
            None
        };
        let state = app.state::<startup::Startup>().state(enabled).await?;
        return Ok(Response {
            id: 0,
            event: String::new(),
            protocol_version: 1,
            owned: core.owned.load(Ordering::SeqCst),
            status: 200,
            body: serde_json::to_string(&state).map_err(|error| error.to_string())?,
            headers: Default::default(),
            error: String::new(),
        });
    }
    if path == "/system/exit" {
        crate::lifecycle::request(&app);
        return Ok(Response {
            id: 0,
            event: String::new(),
            protocol_version: 1,
            owned: core.owned.load(Ordering::SeqCst),
            status: 202,
            body: "{\"accepted\":true}".into(),
            headers: Default::default(),
            error: String::new(),
        });
    }
    let hide_token = path == "/auth/settings";
    let task_changed = window.label() == "task-details"
        && request.method == "POST"
        && ["/tasks/detail", "/tasks/batch"].contains(&path);
    let bridge = core.connect().await?;
    #[cfg(windows)]
    if request.method == "POST"
        && [
            "/system/open-downloads",
            "/tasks/open-folder",
            "/tasks/open-file",
            "/tasks/open-with",
        ]
        .contains(&path)
    {
        bridge.allow_path_foreground().await;
    }
    let mut response = bridge.request(request).await?;
    if let Some(target) = preview_target {
        if *app.state::<windows::Windows>().task_preview.lock().unwrap() != target {
            return Err("Preview target changed during request".into());
        }
    }
    if task_changed && (200..300).contains(&response.status) {
        let _ = app.emit_to("main", "truedown:task-changed", ());
    }
    if hide_token && response.status == 200 {
        let mut value: serde_json::Value =
            serde_json::from_str(&response.body).map_err(|_| "Invalid auth response")?;
        if let Some(object) = value.as_object_mut() {
            object.remove("token");
        }
        response.body = value.to_string();
    }
    Ok(response)
}

#[tauri::command]
pub async fn copy_api_token(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    core: State<'_, Arc<Core>>,
) -> Result<bool, String> {
    if window.label() != "settings" {
        return Err("API credentials are available from settings only".into());
    }
    let response = core
        .connect()
        .await?
        .request(Request::new("GET", "/auth/token"))
        .await?;
    if response.status != 200 {
        return Err("Cannot read the API credential".into());
    }
    let value: serde_json::Value =
        serde_json::from_str(&response.body).map_err(|_| "Invalid credential response")?;
    if value["enabled"] != true {
        return Ok(false);
    }
    let token = value["token"]
        .as_str()
        .ok_or("API credential unavailable")?;
    app.clipboard()
        .write_text(token)
        .map_err(|error| error.to_string())?;
    Ok(true)
}
