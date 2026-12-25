use serde::Deserialize;
use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    Settings,
    Logs,
    About,
    Engine,
    NewTask,
    #[serde(skip)]
    TaskDetails,
    #[serde(skip)]
    TaskPreview,
}

pub struct Windows {
    pub suppress: bool,
    #[cfg(windows)]
    pub main_shown: std::sync::atomic::AtomicBool,
    #[cfg(windows)]
    pub memory: crate::webview::memory::Targets,
    pub creation: tokio::sync::Mutex<()>,
    pub storage: crate::webview::Storage,
    pub task_details: std::sync::Mutex<TaskDetails>,
    pub task_preview: std::sync::Mutex<TaskDetails>,
}

#[derive(Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct TaskDetails {
    id: u64,
    open: bool,
    revision: u64,
}

impl TaskDetails {
    pub fn matches_media(&self, id: u64, revision: u64) -> bool {
        self.open && self.id == id && self.revision == revision
    }

    pub fn matches_request(&self, path: &str) -> bool {
        let Ok(url) = tauri::Url::parse(&format!("http://localhost{path}")) else {
            return false;
        };
        let ids: Vec<_> = url
            .query_pairs()
            .filter(|(key, _)| key == "id")
            .map(|(_, value)| value.into_owned())
            .collect();
        self.open && ids.len() == 1 && ids[0].parse::<u64>().ok() == Some(self.id)
    }
}

pub fn preview_command_allowed(command: &str) -> bool {
    matches!(
        command,
        "core_request"
            | "task_preview_state"
            | "close_auxiliary"
            | "frame_action"
            | "frame_state"
            | "frame_title"
            | "frame_tooltip"
            | "apply_material"
            | "surface_ready"
    )
}

impl Kind {
    fn icon(self) -> tauri::Result<tauri::image::Image<'static>> {
        let bytes: &[u8] = match self {
            Self::Settings | Self::Logs | Self::About | Self::Engine => {
                include_bytes!("../icons/window/settings.png")
            }
            Self::NewTask => include_bytes!("../icons/window/download.png"),
            Self::TaskDetails => include_bytes!("../icons/window/info.png"),
            Self::TaskPreview => include_bytes!("../icons/window/search.png"),
        };
        tauri::image::Image::from_bytes(bytes)
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Settings => "settings",
            Self::Logs | Self::About | Self::Engine => "settings",
            Self::NewTask => "new-task",
            Self::TaskDetails => "task-details",
            Self::TaskPreview => "task-preview",
        }
    }
    fn title(self) -> &'static str {
        if crate::locale::english() {
            return match self {
                Self::Settings | Self::Engine => "Settings",
                Self::Logs => "Application logs",
                Self::About => "About TrueDown",
                Self::NewTask => "New download",
                Self::TaskDetails => "Task details",
                Self::TaskPreview => "File preview",
            };
        }
        match self {
            Self::Settings => "设置",
            Self::Logs => "应用日志",
            Self::About => "关于 TrueDown",
            Self::Engine => "设置",
            Self::NewTask => "新建下载",
            Self::TaskDetails => "任务详情",
            Self::TaskPreview => "下载预览",
        }
    }
    fn url(self) -> &'static str {
        match self {
            Self::Settings => "index.html?window=settings#settings/general",
            Self::Logs => "index.html?window=settings#settings/logs",
            Self::About => "index.html?window=settings#settings/about",
            Self::Engine => "index.html?window=settings#settings/engine",
            Self::NewTask => "index.html?window=new-task",
            Self::TaskDetails => "index.html?window=task-details",
            Self::TaskPreview => "task-preview.html?window=task-preview",
        }
    }
}

pub fn allowed(window: &str, method: &str, path: &str) -> bool {
    match window {
        "main" => match method {
            "GET" => [
                "/tasks",
                "/tasks/changes",
                "/tasks/selection",
                "/settings/file-groups",
                "/system/info",
                "/system/update",
                "/settings/runtime",
                "/settings/collection-layout",
                "/modules",
                "/modules/update",
                "/system/storage",
                "/settings/task-defaults",
            ]
            .contains(&path),
            "POST" => [
                "/settings/file-groups/order",
                "/tasks/batch",
                "/tasks/open-file",
                "/tasks/open-folder",
                "/tasks/clear-done",
                "/queue/pause",
                "/queue/resume",
                "/system/open-downloads",
                "/system/exit",
                "/system/update/restart",
                "/system/update/check",
                "/system/engine/next",
                "/system/engine/select",
                "/modules/update",
            ]
            .contains(&path),
            _ => false,
        },
        "settings" => match method {
            "GET" => [
                "/system/info",
                "/system/storage",
                "/system/logs",
                "/system/update",
                "/settings/runtime",
                "/settings/download-rules",
                "/settings/collection-layout",
                "/settings/lan-transfer",
                "/settings/task-defaults",
                "/settings/file-groups",
                "/settings/tracker-research",
                "/settings/updates",
                "/settings/startup",
                "/modules",
                "/auth/settings",
                "/modules/update",
            ]
            .contains(&path),
            "POST" => [
                "/system/logs",
                "/settings/runtime",
                "/settings/download-rules",
                "/settings/collection-layout",
                "/settings/lan-transfer",
                "/settings/lan-transfer/discover",
                "/settings/lan-transfer/cancel",
                "/settings/lan-transfer/move-local",
                "/settings/task-defaults",
                "/settings/file-groups",
                "/settings/tracker-research",
                "/settings/updates",
                "/settings/startup",
                "/modules",
                "/modules/package",
                "/modules/update",
                "/auth/settings",
                "/system/open-downloads",
                "/system/engine/next",
                "/system/engine/select",
                "/system/update/check",
                "/system/update/restart",
            ]
            .contains(&path),
            "DELETE" => path == "/modules/package",
            _ => false,
        },
        "task-preview" => match method {
            "GET" => matches!(path, "/tasks/preview" | "/tasks/archive-preview"),
            "POST" => {
                ["/tasks/open-file", "/tasks/open-folder", "/tasks/open-with"].contains(&path)
            }
            _ => false,
        },
        "task-details" => match method {
            "GET" => path == "/tasks/detail",
            "POST" => [
                "/tasks/detail",
                "/tasks/batch",
                "/tasks/open-file",
                "/tasks/open-folder",
            ]
            .contains(&path),
            _ => false,
        },
        "new-task" => match method {
            "GET" => [
                "/engine/capabilities",
                "/settings/task-defaults",
                "/settings/download-rules",
                "/modules",
            ]
            .contains(&path),
            "POST" => [
                "/start-headless-download",
                "/start-bt-download",
                "/tasks/probe",
            ]
            .contains(&path),
            _ => false,
        },
        _ => false,
    }
}

pub fn minimum_size(label: &str) -> (f64, f64) {
    match label {
        "settings" => (640.0, 480.0),
        "new-task" => (520.0, 420.0),
        "task-details" => (520.0, 420.0),
        _ => (620.0, 480.0),
    }
}

#[tauri::command]
pub async fn open_auxiliary(app: tauri::AppHandle, kind: Kind) -> Result<(), String> {
    let state = app.state::<Windows>();
    let _creation = state.creation.lock().await;
    if matches!(kind, Kind::NewTask) {
        crate::task_clipboard::capture(&app);
    }
    open_auxiliary_locked(&app, &state, kind, None).await?;
    if matches!(kind, Kind::NewTask) {
        let _ = app.emit_to("new-task", "truedown:task-clipboard", ());
    }
    Ok(())
}

fn group_settings_route(role: &str, group_id: Option<&str>, add: bool) -> Result<String, String> {
    if role != "main" || (add && group_id.is_some()) {
        return Err("Open group settings from the main window".into());
    }
    if let Some(id) = group_id {
        if id.is_empty()
            || id.len() > 64
            || !id.as_bytes()[0].is_ascii_lowercase()
            || !id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err("Invalid file group ID".into());
        }
        return Ok(format!("settings/files/group/{id}"));
    }
    Ok(if add {
        "settings/files/add-group"
    } else {
        "settings/files"
    }
    .into())
}

#[tauri::command]
pub async fn open_group_settings(
    app: tauri::AppHandle,
    window: WebviewWindow,
    group_id: Option<String>,
    add: bool,
) -> Result<(), String> {
    let route = group_settings_route(window.label(), group_id.as_deref(), add)?;
    let state = app.state::<Windows>();
    let _creation = state.creation.lock().await;
    open_auxiliary_locked(&app, &state, Kind::Settings, Some(&route)).await
}

async fn open_auxiliary_locked(
    app: &tauri::AppHandle,
    state: &Windows,
    kind: Kind,
    settings_route: Option<&str>,
) -> Result<(), String> {
    let existing = app.get_webview_window(kind.label());
    #[cfg(windows)]
    let recovered = crate::window_shell::recover(app, kind.label()).await?;
    #[cfg(windows)]
    let existing = recovered.clone().or(existing);
    let reused = existing.is_some();
    let window = if let Some(window) = existing {
        #[cfg(windows)]
        let window = if !state.suppress
            && recovered.is_none()
            && window.is_visible().ok() == Some(false)
            && window.is_minimized().ok() == Some(false)
            && window.is_maximized().ok() == Some(false)
        {
            crate::window_shell::renew(window, kind.icon().map_err(|e| e.to_string())?).await?
        } else {
            window
        };
        window
    } else {
        let (width, height) = match kind {
            Kind::Settings | Kind::Logs | Kind::About | Kind::Engine => (960.0, 760.0),
            Kind::NewTask => (660.0, 560.0),
            Kind::TaskDetails => (640.0, 640.0),
            Kind::TaskPreview => (1000.0, 760.0),
        };
        let (min_width, min_height) = minimum_size(kind.label());
        let window = crate::frame::configure(
            state.storage.configure(WebviewWindowBuilder::new(
                app,
                kind.label(),
                WebviewUrl::App(
                    settings_route
                        .map(|route| format!("index.html?window=settings#{route}"))
                        .unwrap_or_else(|| kind.url().into())
                        .into(),
                ),
            )),
        )
        .title(kind.title())
        .icon(kind.icon().map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .visible(false)
        .transparent(cfg!(any(windows, target_os = "macos")))
        .center()
        .on_navigation(move |url| {
            local_navigation(url)
                && (!matches!(kind, Kind::TaskPreview)
                    || (url.path() == "/task-preview.html"
                        && url.query() == Some("window=task-preview")))
        })
        .on_new_window(move |_, _| {
            if matches!(kind, Kind::TaskPreview) {
                tauri::webview::NewWindowResponse::Deny
            } else {
                tauri::webview::NewWindowResponse::Allow
            }
        })
        .build()
        .map_err(|error| error.to_string())?;
        crate::frame::install_async(&window).await?;
        crate::placement::fit(&window.as_ref().window(), true);
        window
    };
    if let Some(route) = settings_route {
        // A new window receives the intent in its initial URL exactly once.
        if reused {
            let hash =
                serde_json::to_string(&format!("#{route}")).map_err(|error| error.to_string())?;
            window.eval(format!("if (location.hash === {hash}) {{ window.focusFileGroupRoute?.(); }} else {{ location.hash = {hash}; }}"))
                .map_err(|error| error.to_string())?;
        }
    } else if matches!(
        kind,
        Kind::Settings | Kind::Logs | Kind::About | Kind::Engine
    ) {
        let page = match kind {
            Kind::Logs => "logs",
            Kind::About => "about",
            Kind::Engine => "engine",
            _ => "general",
        };
        window
            .emit("truedown:settings-page", page)
            .map_err(|error| error.to_string())?;
    }
    crate::appearance::wait_ready(&window).await?;
    #[cfg(windows)]
    crate::webview::memory::opening(app, kind.label());
    if !state.suppress {
        crate::placement::fit(&window.as_ref().window(), false);
        window
            .show()
            .and_then(|_| window.unminimize())
            .and_then(|_| window.set_focus())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub fn local_navigation(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    ) && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

#[tauri::command]
pub fn close_auxiliary(window: WebviewWindow) -> Result<(), String> {
    if ![
        "settings",
        "logs",
        "about",
        "new-task",
        "task-details",
        "task-preview",
    ]
    .contains(&window.label())
    {
        return Err("This action closes auxiliary windows only".into());
    }
    // Hiding retains unsaved settings and keyboard position across reopen.
    window.hide().map_err(|error| error.to_string())?;
    window_hidden(window.app_handle(), window.label());
    Ok(())
}

fn validate_task_details_request(role: &str, id: u64) -> Result<(), String> {
    if role != "main" || id == 0 || id > 9_007_199_254_740_991 {
        return Err("Open task details from the task list with a valid task ID".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn open_task_details(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: u64,
) -> Result<(), String> {
    validate_task_details_request(window.label(), id)?;
    let state = app.state::<Windows>();
    let _creation = state.creation.lock().await;
    {
        let mut details = state.task_details.lock().unwrap();
        details.id = id;
        details.open = true;
        details.revision += 1;
    }
    open_auxiliary_locked(&app, &state, Kind::TaskDetails, None).await?;
    emit_task_details(&app)
}

#[tauri::command]
pub fn task_details_state(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<TaskDetails, String> {
    if window.label() != "task-details" {
        return Err("Task details state is available only in its own window".into());
    }
    Ok(*app.state::<Windows>().task_details.lock().unwrap())
}

fn emit_task_details(app: &tauri::AppHandle) -> Result<(), String> {
    let details = *app.state::<Windows>().task_details.lock().unwrap();
    app.emit_to("task-details", "truedown:task-details", details)
        .map_err(|error| error.to_string())
}

pub fn window_hidden(app: &tauri::AppHandle, label: &str) {
    #[cfg(windows)]
    crate::webview::memory::hidden(app, label);
    if label == "task-preview" {
        let state = app.state::<Windows>();
        let mut preview = state.task_preview.lock().unwrap();
        preview.open = false;
        preview.revision += 1;
        let snapshot = *preview;
        drop(preview);
        let _ = app.emit_to(label, "truedown:task-preview", snapshot);
        return;
    }
    if label != "task-details" {
        return;
    }
    {
        let state = app.state::<Windows>();
        let mut details = state.task_details.lock().unwrap();
        details.open = false;
        details.revision += 1;
    }
    let _ = emit_task_details(app);
}

#[tauri::command]
pub async fn open_task_preview(
    app: tauri::AppHandle,
    window: WebviewWindow,
    id: u64,
) -> Result<(), String> {
    if !["main", "task-details"].contains(&window.label()) || id == 0 || id > 9_007_199_254_740_991
    {
        return Err("Open preview from a download task".into());
    }
    let state = app.state::<Windows>();
    let _creation = state.creation.lock().await;
    {
        let mut preview = state.task_preview.lock().unwrap();
        preview.id = id;
        preview.open = true;
        preview.revision += 1;
    }
    open_auxiliary_locked(&app, &state, Kind::TaskPreview, None).await?;
    let preview = *state.task_preview.lock().unwrap();
    app.emit_to("task-preview", "truedown:task-preview", preview)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn task_preview_state(
    app: tauri::AppHandle,
    window: WebviewWindow,
) -> Result<TaskDetails, String> {
    if window.label() != "task-preview" {
        return Err("Preview state belongs to its own window".into());
    }
    Ok(*app.state::<Windows>().task_preview.lock().unwrap())
}

#[tauri::command]
pub fn finish_task_window(app: tauri::AppHandle, window: WebviewWindow) -> Result<(), String> {
    if window.label() != "new-task" {
        return Err("Only a task form can finish this action".into());
    }
    window.hide().map_err(|error| error.to_string())?;
    window_hidden(&app, window.label());
    crate::show_main(&app);
    if let Some(main) = app.get_webview_window("main") {
        main.emit("truedown:tasks-created", ())
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn application_logs_are_settings_window_only() {
        for method in ["GET", "POST"] {
            assert!(allowed("settings", method, "/system/logs"));
            assert!(crate::bridge::Request::new(method, "/system/logs")
                .validate()
                .is_ok());
            for role in [
                "main",
                "new-task",
                "task-details",
                "task-preview",
                "confirmation",
                "unknown",
            ] {
                assert!(!allowed(role, method, "/system/logs"));
            }
        }
        for method in ["DELETE", "PUT", "PATCH"] {
            assert!(!allowed("settings", method, "/system/logs"));
        }
    }
    #[test]
    fn task_change_wait_is_main_window_only() {
        assert!(allowed("main", "GET", "/tasks/changes"));
        assert!(!allowed("main", "POST", "/tasks/changes"));
        for role in [
            "settings",
            "new-task",
            "task-details",
            "task-preview",
            "confirmation",
        ] {
            assert!(!allowed(role, "GET", "/tasks/changes"));
        }
    }
    #[test]
    fn preview_reads_and_actions_are_bound_to_the_open_task() {
        let mut target = TaskDetails {
            id: 42,
            open: true,
            revision: 1,
        };
        assert!(target.matches_request("/tasks/preview?id=42&offset=0"));
        assert!(!target.matches_request("/tasks/preview?id=43"));
        assert!(!target.matches_request("/tasks/preview?id=42&id=43"));
        assert!(!target.matches_request("/tasks/preview"));
        assert!(target.matches_media(42, 1));
        assert!(!target.matches_media(42, 2));
        assert!(!target.matches_media(43, 1));
        target.open = false;
        assert!(!target.matches_media(42, 1));
        assert!(!allowed("task-preview", "GET", "/tasks/preview/stream"));
        assert!(!target.matches_request("/tasks/preview?id=42"));
        assert!(allowed("task-preview", "GET", "/tasks/preview"));
        assert!(allowed("task-preview", "POST", "/tasks/open-with"));
        for role in ["main", "settings", "new-task", "task-details"] {
            assert!(!allowed(role, "GET", "/tasks/preview"));
        }
        assert!(!allowed("task-preview", "GET", "/tasks"));
        assert!(!allowed("task-preview", "POST", "/tasks/batch"));
        assert!(preview_command_allowed("core_request"));
        for command in [
            "open_auxiliary",
            "open_task_details",
            "open_task_preview",
            "take_task_clipboard",
            "copy_api_token",
            "edit_action",
            "drop_download_links",
        ] {
            assert!(!preview_command_allowed(command));
        }
    }
    #[test]
    fn auxiliary_icons_are_distinct_from_the_brand_and_each_other() {
        let settings = Kind::Settings.icon().unwrap();
        assert_eq!((settings.width(), settings.height()), (256, 256));
        assert_eq!(settings.rgba(), Kind::About.icon().unwrap().rgba());
        assert_eq!(settings.rgba(), Kind::Logs.icon().unwrap().rgba());
        assert_ne!(settings.rgba(), Kind::NewTask.icon().unwrap().rgba());
        assert_ne!(settings.rgba(), Kind::TaskDetails.icon().unwrap().rgba());
    }
    #[test]
    fn windows_have_only_their_own_operations() {
        assert!(!allowed("about", "POST", "/settings/runtime"));
        assert!(!allowed("logs", "GET", "/auth/token"));
        assert!(!allowed("settings", "POST", "/system/exit"));
        assert!(allowed("settings", "POST", "/settings/runtime"));
        assert!(!allowed("about", "GET", "/system/info"));
        for window in ["main", "settings", "new-task", "task-details"] {
            assert!(!allowed(window, "GET", "/auth/token"));
            assert!(!allowed(
                window,
                "POST",
                "/settings/future-privileged-operation"
            ));
        }
        assert!(!allowed("main", "POST", "/auth/settings"));
        assert!(allowed("main", "GET", "/system/update"));
        assert!(allowed("main", "POST", "/system/update/restart"));
        assert!(allowed("main", "POST", "/system/update/check"));
        for role in ["new-task", "task-details"] {
            assert!(!allowed(role, "GET", "/system/update"));
            assert!(!allowed(role, "POST", "/system/update/restart"));
        }
        assert_eq!(Kind::Engine.label(), "settings");
        assert_eq!(
            Kind::Engine.url(),
            "index.html?window=settings#settings/engine"
        );
        assert!(allowed("main", "POST", "/settings/file-groups/order"));
        assert!(!allowed("main", "POST", "/settings/file-groups"));
        for role in ["settings", "new-task", "task-details"] {
            assert!(!allowed(role, "POST", "/settings/file-groups/order"));
        }
        assert!(!allowed("main", "POST", "/settings/startup"));
        assert!(!allowed("main", "POST", "/tasks/detail"));
        assert!(allowed("task-details", "GET", "/tasks/detail"));
        assert!(allowed("task-details", "POST", "/tasks/detail"));
        assert!(allowed("task-details", "POST", "/tasks/batch"));
        for path in [
            "/tasks",
            "/settings/task-defaults",
            "/auth/settings",
            "/system/exit",
        ] {
            assert!(!allowed("task-details", "GET", path));
            assert!(!allowed("task-details", "POST", path));
        }
        assert!(!allowed("batch-task", "POST", "/start-headless-download"));
        let window = "new-task";
        assert!(allowed(window, "GET", "/engine/capabilities"));
        assert!(allowed(window, "POST", "/tasks/probe"));
        assert!(!allowed(window, "GET", "/tasks/probe"));
        for role in ["main", "settings", "task-details", "task-preview"] {
            assert!(!allowed(role, "GET", "/engine/capabilities"));
            assert!(!allowed(role, "POST", "/tasks/probe"));
        }
        assert!(allowed(window, "GET", "/settings/task-defaults"));
        assert!(allowed(window, "POST", "/start-headless-download"));
        assert!(allowed(window, "POST", "/start-bt-download"));
        assert!(!allowed(window, "POST", "/settings/task-defaults"));
        assert!(!allowed(window, "POST", "/system/exit"));
        assert!(!allowed(window, "GET", "/tasks"));
        assert!(!allowed(window, "GET", "/auth/token"));
    }

    #[test]
    fn group_settings_targets_are_bounded_and_main_only() {
        assert_eq!(
            group_settings_route("main", Some("group-123"), false).unwrap(),
            "settings/files/group/group-123"
        );
        assert_eq!(
            group_settings_route("main", None, true).unwrap(),
            "settings/files/add-group"
        );
        assert_eq!(
            group_settings_route("main", None, false).unwrap(),
            "settings/files"
        );
        for role in [
            "settings",
            "new-task",
            "task-details",
            "context-menu-main-0",
        ] {
            assert!(group_settings_route(role, Some("image"), false).is_err());
        }
        for id in [
            "",
            "../image",
            "image/other",
            "Image",
            "1group",
            "a\";alert(1)",
            &"a".repeat(65),
        ] {
            assert!(group_settings_route("main", Some(id), false).is_err());
        }
        assert!(group_settings_route("main", Some("image"), true).is_err());
    }

    #[test]
    fn main_update_actions_remain_closed_to_task_windows() {
        for (method, path) in [
            ("GET", "/modules/update"),
            ("GET", "/settings/runtime"),
            ("POST", "/modules/update"),
            ("POST", "/system/update/check"),
            ("POST", "/system/engine/next"),
            ("POST", "/system/engine/select"),
        ] {
            assert!(allowed("main", method, path));
            assert!(allowed("settings", method, path));
            for role in ["new-task", "task-details", "task-preview"] {
                assert!(!allowed(role, method, path));
            }
        }
        for path in ["/modules/package", "/settings/runtime", "/auth/settings"] {
            assert!(!allowed("main", "POST", path));
        }
    }

    #[test]
    fn collection_layout_is_writable_only_from_settings() {
        let path = "/settings/collection-layout";
        assert!(allowed("main", "GET", path));
        assert!(allowed("settings", "GET", path));
        assert!(allowed("settings", "POST", path));
        assert!(!allowed("main", "POST", path));
        for role in ["new-task", "task-details", "task-preview"] {
            assert!(!allowed(role, "GET", path));
            assert!(!allowed(role, "POST", path));
        }
    }

    #[test]
    fn lan_transfer_management_is_settings_only() {
        for (method, path) in [
            ("GET", "/settings/lan-transfer"),
            ("POST", "/settings/lan-transfer"),
            ("POST", "/settings/lan-transfer/discover"),
            ("POST", "/settings/lan-transfer/cancel"),
            ("POST", "/settings/lan-transfer/move-local"),
        ] {
            assert!(crate::bridge::Request::new(method, path).validate().is_ok());
            assert!(allowed("settings", method, path));
            for role in ["main", "new-task", "task-details", "task-preview"] {
                assert!(!allowed(role, method, path));
            }
        }
        assert!(!allowed(
            "settings",
            "GET",
            "/settings/lan-transfer/discover"
        ));
        assert!(!allowed("settings", "GET", "/settings/lan-transfer/cancel"));
        assert!(!allowed("settings", "POST", "/lan/v1/imports"));
    }

    #[test]
    fn task_details_requests_are_bounded_and_main_only() {
        assert!(validate_task_details_request("main", 1).is_ok());
        for (role, id) in [
            ("main", 0),
            ("main", 9_007_199_254_740_992),
            ("settings", 1),
            ("task-details", 1),
        ] {
            assert!(validate_task_details_request(role, id).is_err());
        }
        assert!(serde_json::from_str::<Kind>("\"batch-task\"").is_err());
        assert!(serde_json::from_str::<Kind>("\"task-details\"").is_err());
    }
}
