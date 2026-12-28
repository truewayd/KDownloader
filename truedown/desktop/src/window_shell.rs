//! Recreate only the native shell; the live WebView retains its document.
use crate::windows::Kind;
use tauri::{Manager, WebviewWindow, WindowBuilder};

#[derive(Default)]
pub struct Shells {
    retained: std::sync::Mutex<std::collections::HashMap<String, Retained>>,
    retired: tokio::sync::Notify,
}

impl Shells {
    pub fn window_destroyed(&self) {
        self.retired.notify_waiters();
    }
}

#[derive(Clone)]
struct Retained {
    retiring: Option<tauri::Window>,
    webview: tauri::Webview,
    title: String,
    position: tauri::PhysicalPosition<i32>,
    size: tauri::PhysicalSize<u32>,
    scale: f64,
    icon: tauri::image::Image<'static>,
    resizable: bool,
    maximizable: bool,
}

// Creation is serialized by Windows::creation. If native allocation or frame
// setup fails, retain the document and retry attachment on the next open.
pub async fn reopen(app: &tauri::AppHandle, label: &str) -> Result<Option<WebviewWindow>, String> {
    let retained = app
        .state::<Shells>()
        .retained
        .lock()
        .map_err(|e| e.to_string())?
        .get(label)
        .cloned();
    if let Some(retained) = retained {
        return complete(app, label, retained).await.map(Some);
    }
    let Some(window) = app.get_webview_window(label) else {
        return Ok(None);
    };
    if crate::webview::memory::prepared(app, label) || !can_renew(&window) {
        return Ok(Some(window));
    }
    renew(window).await.map(Some)
}

fn can_renew(window: &WebviewWindow) -> bool {
    let state = window.state::<crate::windows::Windows>();
    !state.suppress
        && (window.label() != "main" || state.main_shown.load(std::sync::atomic::Ordering::SeqCst))
        && window.is_visible().ok() == Some(false)
        && window.is_minimized().ok() == Some(false)
        && window.is_maximized().ok() == Some(false)
}

// Called only under Windows::creation. Leave rapid reopens and failed
// attachments to the normal foreground path.
pub async fn prepare_hidden(app: &tauri::AppHandle, label: &str) -> Result<bool, String> {
    let Some(window) = app.get_webview_window(label) else {
        return Ok(false);
    };
    if !can_renew(&window) {
        return Ok(false);
    }
    renew(window).await.map(|_| true)
}

async fn renew(window: WebviewWindow) -> Result<WebviewWindow, String> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    let icon = if label == "main" {
        crate::full_resolution_icon()
            .or_else(|| {
                app.default_window_icon()
                    .map(|icon| icon.clone().to_owned())
            })
            .ok_or("Missing main window icon")?
    } else {
        [
            Kind::Settings,
            Kind::NewTask,
            Kind::TaskDetails,
            Kind::TaskPreview,
        ]
        .into_iter()
        .find(|kind| kind.label() == label)
        .ok_or("Unknown native shell")?
        .icon()
        .map_err(|e| e.to_string())?
    };
    let title = window.title().map_err(|e| e.to_string())?;
    let position = window.outer_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let resizable = window.is_resizable().map_err(|e| e.to_string())?;
    let maximizable = window.is_maximizable().map_err(|e| e.to_string())?;
    let parking = if let Some(parking) = app.get_window("native-shell-parking") {
        parking
    } else {
        WindowBuilder::new(&app, "native-shell-parking")
            .visible(false)
            .skip_taskbar(true)
            .focused(false)
            .inner_size(size.width as f64 / scale, size.height as f64 / scale)
            .build()
            .map_err(|e| e.to_string())?
    };
    // Wry sizes the document to each parent. Avoid a temporary layout at
    // the parking window's previous size, including across DPI changes.
    if parking.webviews().is_empty() && parking.inner_size().ok() != Some(size) {
        parking.set_size(size).map_err(|e| e.to_string())?;
    }
    let webview: &tauri::Webview = window.as_ref();
    let webview = webview.clone();
    let retiring = webview.window();
    webview.reparent(&parking).map_err(|e| e.to_string())?;
    let retained = Retained {
        retiring: Some(retiring),
        webview,
        title,
        position,
        size,
        scale,
        icon,
        resizable,
        maximizable,
    };
    app.state::<Shells>()
        .retained
        .lock()
        .map_err(|e| e.to_string())?
        .insert(label.clone(), retained.clone());
    complete(&app, &label, retained).await
}

async fn complete(
    app: &tauri::AppHandle,
    label: &str,
    mut retained: Retained,
) -> Result<WebviewWindow, String> {
    if let Some(old) = retained.retiring.as_ref() {
        if app.get_window(label).is_some() {
            old.destroy().map_err(|e| e.to_string())?;
        }
        let shells = app.state::<Shells>();
        let retired = async {
            loop {
                // Subscribe before checking the label to avoid missing a
                // destruction event between the lookup and the await.
                let changed = shells.retired.notified();
                if app.get_window(label).is_none() {
                    break;
                }
                changed.await;
            }
        };
        if tokio::time::timeout(std::time::Duration::from_secs(3), retired)
            .await
            .is_err()
            && app.get_window(label).is_some()
        {
            return Err("Native shell retirement timed out; the document is retained".into());
        }
        retained.retiring = None;
        shells
            .retained
            .lock()
            .map_err(|e| e.to_string())?
            .insert(label.to_owned(), retained.clone());
    }
    let Retained {
        webview,
        title,
        position,
        size,
        scale,
        icon,
        resizable,
        maximizable,
        ..
    } = retained;
    let native = if let Some(native) = app.get_window(label) {
        native
    } else {
        WindowBuilder::new(app, label)
            .title(title)
            .icon(icon)
            .map_err(|e| e.to_string())?
            .inner_size(size.width as f64 / scale, size.height as f64 / scale)
            .visible(false)
            .resizable(resizable)
            .maximizable(maximizable)
            .transparent(true)
            .build()
            .map_err(|e| e.to_string())?
    };
    crate::placement::forget_minimum(app, label);
    native.set_position(position).map_err(|e| e.to_string())?;
    webview.reparent(&native).map_err(|e| e.to_string())?;
    let window = app
        .get_webview_window(label)
        .ok_or("Native shell attachment failed")?;
    crate::frame::install_async(&window).await?;
    let offset = crate::frame::sizing_offset(&native)?;
    native
        .set_size(tauri::LogicalSize::new(
            (size.width as f64 / scale - offset.0).max(1.0),
            (size.height as f64 / scale - offset.1).max(1.0),
        ))
        .map_err(|e| e.to_string())?;
    // Finish native geometry before material restoration and the first show.
    // restore awaits the UI thread after the queued placement operation.
    crate::placement::fit(&native, false);
    crate::appearance::restore(&window).await?;
    app.state::<Shells>()
        .retained
        .lock()
        .map_err(|e| e.to_string())?
        .remove(label);
    Ok(window)
}
