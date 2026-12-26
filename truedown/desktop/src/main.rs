#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod appearance;
mod bridge;
mod build_info;
mod commands;
mod confirmations;
mod context_menus;
mod core;
mod download_notifications;
mod drops;
mod editing;
mod frame;
mod lifecycle;
mod locale;
#[cfg(all(debug_assertions, target_os = "macos"))]
mod macos_acceptance;
mod menu_icons;
mod pickers;
mod placement;
mod popup_cache;
mod preview_media;
mod profile;
mod startup;
mod task_clipboard;
mod tray_actions;
mod tray_image;
mod update;
mod webview;
#[cfg(windows)]
mod window_shell;
mod windows;

use core::Core;
use std::sync::{atomic::Ordering, Arc};
use tauri::{
    menu::{IconMenuItem, Menu},
    tray::TrayIconBuilder,
    Manager, WindowEvent,
};
use tokio::sync::Mutex;

fn full_resolution_icon() -> Option<tauri::image::Image<'static>> {
    use tauri::image::Image;
    static ICON: std::sync::OnceLock<Option<Image<'static>>> = std::sync::OnceLock::new();
    let icon = ICON
        .get_or_init(|| Image::from_bytes(include_bytes!("../icons/notification.png")).ok())
        .as_ref()?;
    Some(Image::new(icon.rgba(), icon.width(), icon.height()))
}

#[derive(Default)]
struct MainStartup {
    ready: bool,
    open_requested: bool,
}

fn show_main_surface(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.show()?;
    #[cfg(windows)]
    window
        .state::<windows::Windows>()
        .main_shown
        .store(true, Ordering::SeqCst);
    Ok(())
}

fn show_main(app: &tauri::AppHandle) {
    // A second launch can arrive inside WebView creation, before the main
    // window or its managed state exists. Replay one Open after setup.
    {
        let startup = app.state::<std::sync::Mutex<MainStartup>>();
        let mut startup = startup.lock().unwrap();
        if !startup.ready {
            startup.open_requested = true;
            return;
        }
    }
    if app.state::<Arc<Core>>().closing.load(Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<windows::Windows>();
        let _creation = state.creation.lock().await;
        if state.suppress {
            #[cfg(windows)]
            webview::memory::opening(&app, "main");
            return;
        }
        #[cfg(windows)]
        let recovered = match window_shell::recover(&app, "main").await {
            Ok(value) => value,
            Err(error) => {
                eprintln!("Cannot restore main window: {error}");
                return;
            }
        };
        let existing = app.get_webview_window("main");
        #[cfg(windows)]
        let existing = recovered.clone().or(existing);
        if let Some(window) = existing {
            if let Err(error) = appearance::wait_ready(&window).await {
                eprintln!("Cannot show main window: {error}");
                return;
            }
            #[cfg(windows)]
            let window = if recovered.is_none()
                && state.main_shown.load(Ordering::SeqCst)
                && window.is_visible().ok() == Some(false)
                && window.is_minimized().ok() == Some(false)
                && window.is_maximized().ok() == Some(false)
            {
                let Some(icon) = full_resolution_icon().or_else(|| {
                    app.default_window_icon()
                        .map(|icon| icon.clone().to_owned())
                }) else {
                    return;
                };
                match window_shell::renew(window, icon).await {
                    Ok(window) => window,
                    Err(error) => {
                        eprintln!("Cannot renew main window: {error}");
                        return;
                    }
                }
            } else {
                window
            };
            if app.state::<Arc<Core>>().closing.load(Ordering::SeqCst) {
                return;
            }
            placement::fit(&window.as_ref().window(), false);
            #[cfg(windows)]
            webview::memory::opening(&app, "main");
            if show_main_surface(&window).is_err() {
                return;
            }
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    });
}
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut data_dir = None;
    let mut background = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--background" | "background" => background = true,
            "--data-dir" => {
                index += 1;
                data_dir = args.get(index).cloned();
                if data_dir.is_none() {
                    eprintln!("--data-dir requires a directory");
                    return;
                }
            }
            _ => {
                eprintln!("Unsupported desktop argument");
                return;
            }
        }
        index += 1;
    }
    let base = std::env::current_exe()
        .expect("desktop executable")
        .parent()
        .unwrap()
        .to_path_buf();
    let replacement = match update::before_start(&base, background) {
        #[cfg(windows)]
        Ok(update::Launch::Forwarded) => return,
        Ok(launch) => launch == update::Launch::Replacement,
        Err(error) => {
            eprintln!("Native update recovery: {error}");
            std::process::exit(1);
        }
    };
    let profile =
        match tauri::async_runtime::block_on(profile::Profile::resolve(&base, data_dir.as_deref()))
        {
            Ok(profile) => profile,
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        };
    let identity = profile.identity();
    let startup =
        startup::Startup::new(&identity, profile.data_directory).expect("resolve login startup");
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = format!("io.truewayd.truedown.p{identity}");
    context.config_mut().app.macos_private_api = cfg!(target_os = "macos");
    for window in &mut context.config_mut().app.windows {
        window.transparent = cfg!(any(windows, target_os = "macos"));
        // Build explicitly after the core commits any profile migration. Tauri's
        // config path accepts relative paths only; the builder accepts the
        // authoritative absolute cache path returned by the Go profile owner.
        window.create = false;
    }
    // Start hidden at creation time, so background launches never flash a window.
    if background {
        for window in &mut context.config_mut().app.windows {
            window.visible = false;
        }
    }
    let core = Arc::new(Core::new(
        base.join(if cfg!(windows) {
            "truedown-core.exe"
        } else {
            "truedown-core"
        }),
        data_dir.clone(),
    ));
    let application = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("tdmedia", preview_media::serve)
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args
                .iter()
                .any(|arg| arg == "--background" || arg == "background")
            {
                show_main(app)
            }
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("appearance")
                .js_init_script(appearance::initialization().to_string())
                .build(),
        )
        .manage(core.clone())
        .manage(std::sync::Mutex::new(MainStartup::default()))
        .manage(lifecycle::Exit::default())
        .manage(startup)
        .manage(placement::Tracker::default())
        .manage(pickers::DirectoryPickers::default())
        .manage(confirmations::Confirmations::default())
        .manage(context_menus::Menus::default())
        .manage(popup_cache::Cache::default())
        .manage(drops::Drops::default())
        .manage(task_clipboard::Clipboard::default())
        .invoke_handler(|invoke| {
            if invoke.message.webview_ref().label() == "task-preview"
                && !windows::preview_command_allowed(invoke.message.command())
            {
                invoke.resolver.reject("Unavailable in preview windows");
                return true;
            }
            if invoke
                .message
                .webview_ref()
                .label()
                .starts_with("context-menu-")
                && !matches!(
                    invoke.message.command(),
                    "context_menu_init" | "context_menu_ready" | "context_menu_answer"
                )
            {
                invoke.resolver.reject("Unavailable in menu windows");
                return true;
            }
            if invoke
                .message
                .webview_ref()
                .label()
                .starts_with("confirmation-")
                && !confirmations::command_allowed(invoke.message.command())
            {
                invoke
                    .resolver
                    .reject("Unavailable in confirmation windows");
                return true;
            }
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                locale::set_application_language,
                commands::core_request,
                commands::desktop_state,
                commands::copy_api_token,
                task_clipboard::task_clipboard_hint,
                task_clipboard::take_task_clipboard,
                commands::take_dropped_torrent,
                commands::drop_download_links,
                commands::edit_action,
                commands::tray_settings,
                commands::confirm_action,
                confirmations::confirmation_init,
                confirmations::confirmation_ready,
                confirmations::confirmation_answer,
                confirmations::confirmation_cancel,
                context_menus::show_context_menu,
                context_menus::context_menu_init,
                context_menus::context_menu_ready,
                context_menus::context_menu_answer,
                context_menus::context_menu_cancel,
                context_menus::context_menu_key,
                popup_cache::prepare_popup,
                windows::open_auxiliary,
                windows::open_group_settings,
                windows::open_task_details,
                windows::open_task_preview,
                windows::task_preview_state,
                windows::task_details_state,
                windows::close_auxiliary,
                windows::finish_task_window,
                frame::frame_action,
                frame::frame_state,
                frame::frame_title,
                frame::frame_tooltip,
                pickers::choose_download_directory,
                appearance::apply_material,
                appearance::surface_ready,
                update::desktop_ready
            ];
            handler(invoke)
        })
        .setup(move |app| {
            app.manage(appearance::Surfaces::default());
            #[cfg(windows)]
            app.manage(appearance::Materials::default());
            #[cfg(windows)]
            app.manage(window_shell::Shells::default());
            if let Err(error) = app.state::<startup::Startup>().migrate_legacy() {
                eprintln!("Cannot migrate login registration: {error}");
            }
            let core = app.state::<Arc<Core>>().inner().clone();
            // An owned core can start applying a staged update while WebView2
            // or the tray is still initializing on the UI thread.
            let exit_app = app.handle().clone();
            let exit_signal = core.stop_requested.clone();
            tauri::async_runtime::spawn(async move {
                exit_signal.notified().await;
                lifecycle::request(&exit_app);
            });
            if let Err(error) = tauri::async_runtime::block_on(core.connect()) {
                // The API can accept an update restart before the shell finishes
                // its startup handshake. Honor the authenticated stop event
                // through the normal exit coordinator, not a setup panic.
                if core.closing.load(Ordering::SeqCst) {
                    lifecycle::request(app.handle());
                    return Ok(());
                }
                return Err(std::io::Error::other(error).into());
            }
            let profile = match tauri::async_runtime::block_on(profile::Profile::resolve(
                &base,
                data_dir.as_deref(),
            )) {
                Ok(profile) => profile,
                Err(_) if core.closing.load(Ordering::SeqCst) => {
                    lifecycle::request(app.handle());
                    return Ok(());
                }
                Err(error) => return Err(std::io::Error::other(error).into()),
            };
            let tray_settings = Arc::new(
                tray_actions::TraySettings::load(std::path::PathBuf::from(
                    &profile.tray_settings_file,
                ))
                .map_err(std::io::Error::other)?,
            );
            let menu_on_left_click = tray_settings.menu_on_left_click();
            app.manage(tray_settings);
            app.manage(update::Health::new(
                std::path::PathBuf::from(&profile.paths.state).join("updates"),
            ));
            if replacement {
                update::watch_startup(app.handle());
            }
            app.manage(windows::Windows {
                suppress: cfg!(debug_assertions)
                    && std::env::var("TRUEDOWN_DESKTOP_TEST").as_deref() == Ok("1"),
                creation: Mutex::new(()),
                #[cfg(windows)]
                main_shown: Default::default(),
                #[cfg(windows)]
                memory: Default::default(),
                storage: webview::Storage::new(&profile),
                task_details: Default::default(),
                task_preview: Default::default(),
            });
            for config in &app.config().app.windows {
                let builder = frame::configure(
                    app.state::<windows::Windows>()
                        .storage
                        .configure(tauri::WebviewWindowBuilder::from_config(app, config)?),
                );
                #[cfg(all(windows, debug_assertions))]
                let builder = if replacement
                    && config.label == "main"
                    && app.state::<windows::Windows>().suppress
                    && std::env::var("TRUEDOWN_DESKTOP_TEST_MISSING_SURFACE").as_deref() == Ok("1")
                {
                    builder.disable_javascript()
                } else {
                    builder
                };
                let builder = if config.label == "main" {
                    if let Some(icon) = full_resolution_icon() {
                        builder.icon(icon)?
                    } else {
                        builder
                    }
                } else {
                    builder
                };
                let window = builder
                    .visible(false)
                    .on_navigation(windows::local_navigation)
                    .build()?;
                frame::install(&window).map_err(std::io::Error::other)?;
                placement::fit(&window.as_ref().window(), true);
                #[cfg(windows)]
                if background && window.label() == "main" {
                    webview::memory::hidden(app.handle(), "main");
                }
                if config.visible && !background && !app.state::<windows::Windows>().suppress {
                    tauri::async_runtime::spawn(async move {
                        match appearance::wait_ready(&window).await {
                            Ok(()) => {
                                if let Err(error) = show_main_surface(&window) {
                                    eprintln!("Cannot show main window: {error}");
                                }
                            }
                            Err(error) => eprintln!("Cannot show main window: {error}"),
                        }
                    });
                }
            }
            let item = |id, text, icon| {
                IconMenuItem::with_id(
                    app,
                    id,
                    text,
                    true,
                    Some(menu_icons::image(icon)?),
                    None::<&str>,
                )
            };
            let new = item("tray-new", "新建", menu_icons::Icon::Download)?;
            let open = item("tray-open", "打开", menu_icons::Icon::AppWindow)?;
            let settings = item("settings", "设置", menu_icons::Icon::Settings)?;
            let exit = item("tray-exit", "退出", menu_icons::Icon::Power)?;
            let menu = Menu::with_items(app, &[&new, &open, &settings, &exit])?;
            app.manage(locale::TrayLabels(vec![
                (new, "新建下载", "New download"),
                (open, "打开", "Open TrueDown"),
                (settings, "设置", "Settings"),
                (exit, "退出", "Quit"),
            ]));
            // macOS renders an 18pt status item using its exact Retina raster.
            let icon =
                tray_image::image_for_pixels(if cfg!(target_os = "macos") { 36 } else { 32 })?;
            let tray = TrayIconBuilder::with_id("main-tray")
                .icon_templated(icon)
                .tooltip("TrueDown")
                .show_menu_on_left_click(menu_on_left_click);
            // AppIndicator/macOS own tray popup placement and activation.
            let tray = if cfg!(windows) {
                tray
            } else {
                tray.menu(&menu)
            };
            let tray = tray
                .on_menu_event(|app, event| tray_actions::menu_action(app, event.id.as_ref()))
                .on_tray_icon_event(|tray, event| {
                    tray_actions::handle(tray.app_handle(), event);
                })
                .build(app)?;
            tray_image::track(tray);
            let open_requested = {
                let startup = app.state::<std::sync::Mutex<MainStartup>>();
                let mut startup = startup.lock().unwrap();
                startup.ready = true;
                startup.open_requested
            };
            if open_requested {
                show_main(app.handle());
            }
            let app_handle = app.handle().clone();
            download_notifications::start(
                app.handle(),
                core.clone(),
                std::path::PathBuf::from(&profile.paths.cache),
            );
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                    if core.closing.load(Ordering::SeqCst) {
                        break;
                    }
                    let _ = core.connect().await;
                    if core.exited.load(Ordering::SeqCst) {
                        lifecycle::request(&app_handle);
                        break;
                    }
                }
            });
            #[cfg(all(debug_assertions, target_os = "macos"))]
            macos_acceptance::start(app.handle());
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                frame::navigation_started(webview);
            }
        })
        .on_window_event(|window, event| {
            if window.label().starts_with("confirmation-")
                || window.label().starts_with("context-menu-")
            {
                return;
            }
            if let WindowEvent::DragDrop(event) = event {
                drops::drag_event(window, event);
            }
            if let WindowEvent::ScaleFactorChanged { .. } = event {
                placement::fit(window, false);
            }
            if let WindowEvent::Moved(_) = event {
                placement::moved(window);
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if window.hide().is_ok() {
                    windows::window_hidden(window.app_handle(), window.label());
                }
            }
        })
        .build(context)
        .expect("initialize TrueDown desktop");
    application.run(move |app, event| {
        if let tauri::RunEvent::ExitRequested { api, .. } = event {
            if !app.state::<lifecycle::Exit>().complete() {
                api.prevent_exit();
                lifecycle::request(app);
            }
        }
    });
}
