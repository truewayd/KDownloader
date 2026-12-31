use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use tauri::Manager;

#[derive(Default)]
pub struct Exit {
    requested: AtomicBool,
    complete: AtomicBool,
}

impl Exit {
    fn begin(&self) -> bool {
        !self.requested.swap(true, Ordering::SeqCst)
    }
    pub fn complete(&self) -> bool {
        self.complete.load(Ordering::SeqCst)
    }

    fn core_stopped(&self) {
        #[cfg(not(windows))]
        self.complete.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        if !self.complete.swap(true, Ordering::SeqCst) {
            std::thread::spawn(|| {
                std::thread::sleep(std::time::Duration::from_secs(5));
                finish_process();
            });
        }
    }
}

fn hide(app: &tauri::AppHandle) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_visible(false);
    }
    for window in app.webview_windows().into_values() {
        let _ = window.hide();
    }
}

#[cfg(windows)]
fn finish_process() -> ! {
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, TerminateProcess};
    // ExitProcess stops the watchdog before running DLL detach callbacks.
    // After cleanup, avoid getting stranded in a callback on the last thread.
    unsafe { TerminateProcess(GetCurrentProcess(), 0) };
    std::process::exit(0)
}

#[cfg(windows)]
pub fn finish_windows(app: &tauri::AppHandle) -> ! {
    let exit = app.state::<Exit>();
    if !exit.complete() {
        // Tao sends Exit directly for WM_ENDSESSION, bypassing ExitRequested.
        exit.begin();
        let core = app.state::<Arc<crate::core::Core>>();
        core.closing.store(true, Ordering::SeqCst);
        hide(app);
        tauri::async_runtime::block_on(core.shutdown());
        exit.core_stopped();
    }
    app.cleanup_before_exit();
    finish_process()
}

pub fn request(app: &tauri::AppHandle) {
    if !app.state::<Exit>().begin() {
        return;
    }
    let core = app.state::<Arc<crate::core::Core>>().inner().clone();
    core.closing.store(true, Ordering::SeqCst);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let target = app.clone();
        let (hidden, ready) = tokio::sync::oneshot::channel();
        // Dispatch from the worker. Tauri runs this inline if called by a tray
        // event on the UI thread, which would prevent the timeout from starting.
        let _ = app.run_on_main_thread(move || {
            hide(&target);
            let _ = hidden.send(());
        });
        #[cfg(windows)]
        if tokio::time::timeout(std::time::Duration::from_secs(2), ready)
            .await
            .is_err()
        {
            eprintln!("TrueDown window shutdown did not respond; stopping the core");
        }
        #[cfg(not(windows))]
        let _ = ready.await;
        core.shutdown().await;
        app.state::<Exit>().core_stopped();
        app.exit(0);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_exit_cannot_skip_pending_cleanup() {
        let state = Exit::default();
        assert!(state.begin());
        assert!(!state.begin());
        assert!(!state.complete());
        state.complete.store(true, Ordering::SeqCst);
        assert!(state.complete());
        assert!(!state.begin());
    }
}
