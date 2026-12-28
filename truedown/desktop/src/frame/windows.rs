//! Extend the client into the caption while keeping DWM's real caption buttons.
//! The WebView region excludes those buttons, so its child HWND cannot obscure
//! their painting or consume native caption input (including Snap).
//! An active DOM tooltip can reveal its bounded, rounded footprint temporarily.
use std::{cell::RefCell, ptr::null_mut, rc::Rc};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::{
        Dwm::{DwmDefWindowProc, DwmExtendFrameIntoClientArea, DwmFlush},
        Gdi::{
            BeginPaint, CombineRgn, CreateRectRgn, CreateRoundRectRgn, DeleteObject, EndPaint,
            FillRect, GetClipBox, GetStockObject, InvalidateRect, ScreenToClient, SetWindowRgn,
            BLACK_BRUSH, HDC, HRGN, PAINTSTRUCT, RGN_AND, RGN_DIFF, RGN_OR,
        },
    },
    UI::{
        Controls::MARGINS,
        HiDpi::{AdjustWindowRectExForDpi, GetDpiForWindow, GetSystemMetricsForDpi},
        Input::KeyboardAndMouse::{GetAsyncKeyState, IsWindowEnabled, ReleaseCapture, VK_LBUTTON},
        Shell::{DefSubclassProc, GetWindowSubclass, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

const SUBCLASS: usize = 0x54444652;
const TOOLTIP_SUBCLASS: usize = 0x54445450;
pub const BUTTON_WIDTH: f64 = 144.0;
pub const CAPTION_HEIGHT: f64 = 40.0;
// Match the space for the sidebar controls or title in native-frame.css.
const CAPTION_CONTENT_WIDTH: f64 = 216.0;

#[derive(Default)]
struct Tooltip {
    session: u32,
    revision: u32,
    bounds: Option<super::TooltipBounds>,
    base_clip: Option<CaptionClip>,
}

#[derive(Clone, Copy, PartialEq)]
struct CaptionClip {
    edge: i32,
    top: i32,
    left: i32,
    right: i32,
    bottom: i32,
}

type TooltipState = Rc<RefCell<Tooltip>>;

unsafe fn tooltip_state(hwnd: HWND) -> Option<TooltipState> {
    let mut data = 0;
    if GetWindowSubclass(hwnd, Some(procedure), SUBCLASS, &mut data) == 0 || data == 0 {
        None
    } else {
        Some((*(data as *const TooltipState)).clone())
    }
}

// The WebView survives native shell renewal, so it owns the session lifetime.
// Each attached frame shares that state but still clears its visible footprint.
unsafe fn retained_tooltip_state(child: HWND) -> Result<TooltipState, String> {
    let mut existing = 0;
    if GetWindowSubclass(
        child,
        Some(tooltip_lifetime),
        TOOLTIP_SUBCLASS,
        &mut existing,
    ) != 0
        && existing != 0
    {
        return Ok((*(existing as *const TooltipState)).clone());
    }
    let state = Rc::new(RefCell::new(Tooltip::default()));
    let data = Box::into_raw(Box::new(state.clone()));
    if SetWindowSubclass(
        child,
        Some(tooltip_lifetime),
        TOOLTIP_SUBCLASS,
        data as usize,
    ) == 0
    {
        drop(Box::from_raw(data));
        return Err(std::io::Error::last_os_error().to_string());
    }
    Ok(state)
}

unsafe extern "system" fn tooltip_lifetime(
    hwnd: HWND,
    message: u32,
    wp: WPARAM,
    lp: LPARAM,
    _: usize,
    data: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(tooltip_lifetime), TOOLTIP_SUBCLASS);
        drop(Box::from_raw(data as *mut TooltipState));
    }
    DefSubclassProc(hwnd, message, wp, lp)
}

pub unsafe fn tooltip(
    hwnd: HWND,
    session: u32,
    revision: u32,
    bounds: Option<super::TooltipBounds>,
) -> Result<u32, String> {
    let shared = tooltip_state(hwnd).ok_or("Native frame unavailable")?;
    let mut state = shared.borrow_mut();
    let was_revealing = state.bounds.is_some();
    if session == 0 {
        state.session = state
            .session
            .checked_add(1)
            .ok_or("Tooltip session exhausted")?;
        state.revision = 0;
        state.bounds = None;
    } else if state.session == session && revision > state.revision {
        state.revision = revision;
        // Hover tooltips also belong to visible, inactive windows.
        state.bounds = bounds.filter(|bounds| {
            let mut rect = RECT::default();
            IsWindowVisible(hwnd) != 0
                && GetClientRect(hwnd, &mut rect) != 0
                && overlaps_caption(bounds, &rect, pixels(hwnd, CAPTION_HEIGHT))
        });
    } else {
        return Ok(state.session);
    }
    let current = state.session;
    let revealing = state.bounds.is_some();
    drop(state);
    if !was_revealing && !revealing {
        return Ok(current);
    }
    refresh(hwnd, false);
    if revealing {
        // The DOM waits for this acknowledgement before presenting pixels.
        // Commit the region to DWM before releasing that first visible frame.
        DwmFlush();
    }
    Ok(current)
}

// Ordinary tooltips need neither a new WebView region nor a compositor wait.
// Use the viewport ratio because WebView zoom can differ from monitor DPI.
fn overlaps_caption(bounds: &super::TooltipBounds, rect: &RECT, top: i32) -> bool {
    bounds.top * (rect.right as f64 / bounds.viewport_width) < top as f64
}

unsafe fn tooltip_region(bounds: super::TooltipBounds, rect: &RECT) -> HRGN {
    // CSS viewport ratios include WebView zoom as well as monitor DPI.
    let scale = rect.right as f64 / bounds.viewport_width;
    if !bounds.valid()
        || !(0.25..=8.0).contains(&scale)
        || (bounds.viewport_height * scale - rect.bottom as f64).abs() > 2.0
    {
        return null_mut();
    }
    let radius = (bounds.radius * scale * 2.0).round() as i32;
    CreateRoundRectRgn(
        (bounds.left * scale).floor() as i32,
        (bounds.top * scale).floor() as i32,
        ((bounds.left + bounds.width) * scale).ceil() as i32 + 1,
        ((bounds.top + bounds.height) * scale).ceil() as i32 + 1,
        radius,
        radius,
    )
}

pub unsafe fn sizing_offset(hwnd: HWND) -> Result<(f64, f64), String> {
    let mut inner = RECT::default();
    let mut outer = RECT::default();
    if GetClientRect(hwnd, &mut inner) == 0 || GetWindowRect(hwnd, &mut outer) == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let mut standard = inner;
    let dpi = GetDpiForWindow(hwnd).max(96);
    if AdjustWindowRectExForDpi(
        &mut standard,
        GetWindowLongW(hwnd, GWL_STYLE) as u32,
        (!GetMenu(hwnd).is_null()) as i32,
        GetWindowLongW(hwnd, GWL_EXSTYLE) as u32,
        dpi,
    ) == 0
    {
        return Err(std::io::Error::last_os_error().to_string());
    }
    let scale = dpi as f64 / 96.0;
    Ok((
        ((standard.right - standard.left) - (outer.right - outer.left)) as f64 / scale,
        ((standard.bottom - standard.top) - (outer.bottom - outer.top)) as f64 / scale,
    ))
}

unsafe fn caption_hit(hwnd: HWND, point: &POINT) -> Option<LRESULT> {
    // DWM does not hit-test hidden windows. The OS accessibility rectangles
    // still describe its real controls, and also cover transient DWM refreshes.
    let mut info = TITLEBARINFOEX {
        cbSize: std::mem::size_of::<TITLEBARINFOEX>() as u32,
        ..Default::default()
    };
    SendMessageW(
        hwnd,
        WM_GETTITLEBARINFOEX,
        0,
        (&mut info as *mut TITLEBARINFOEX) as LPARAM,
    );
    for (index, hit) in [(2, HTMINBUTTON), (3, HTMAXBUTTON), (5, HTCLOSE)] {
        let rect = info.rgrect[index];
        if point.x >= rect.left
            && point.x < rect.right
            && point.y >= rect.top
            && point.y < rect.bottom
        {
            return Some(hit as LRESULT);
        }
    }
    None
}

unsafe fn pixels(hwnd: HWND, logical: f64) -> i32 {
    (logical * GetDpiForWindow(hwnd).max(96) as f64 / 96.0).ceil() as i32
}

fn screen_point_parameter(point: POINT) -> LPARAM {
    ((u32::from(point.y as u16) << 16) | u32::from(point.x as u16)) as LPARAM
}

fn screen_point(parameter: LPARAM) -> POINT {
    POINT {
        x: parameter as i16 as i32,
        y: (parameter >> 16) as i16 as i32,
    }
}

pub(super) unsafe fn show_system_menu(hwnd: HWND, point: POINT) {
    if IsWindowVisible(hwnd) == 0 || IsWindowEnabled(hwnd) == 0 || GetForegroundWindow() != hwnd {
        return;
    }
    let menu = GetSystemMenu(hwnd, 0);
    if menu.is_null() {
        return;
    }
    let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
    let maximized = IsZoomed(hwnd) != 0;
    let minimized = IsIconic(hwnd) != 0;
    for (command, enabled) in [
        (SC_RESTORE, maximized || minimized),
        (SC_MOVE, !maximized && !minimized),
        (
            SC_SIZE,
            !maximized && !minimized && style & WS_THICKFRAME != 0,
        ),
        (SC_MINIMIZE, !minimized && style & WS_MINIMIZEBOX != 0),
        (SC_MAXIMIZE, !maximized && style & WS_MAXIMIZEBOX != 0),
    ] {
        EnableMenuItem(
            menu,
            command,
            MF_BYCOMMAND | if enabled { MF_ENABLED } else { MF_GRAYED },
        );
    }
    let selected = TrackPopupMenuEx(
        menu,
        TPM_LEFTALIGN | TPM_WORKAREA | TPM_NOANIMATION | TPM_RETURNCMD | TPM_RIGHTBUTTON,
        point.x,
        point.y,
        hwnd,
        std::ptr::null(),
    );
    if selected != 0 {
        let parameter = if matches!(selected as u32, SC_MOVE | SC_SIZE) {
            // Let USER32 choose its default caption point or sizing edge.
            -1
        } else {
            screen_point_parameter(point)
        };
        PostMessageW(hwnd, WM_SYSCOMMAND, selected as usize, parameter);
    }
}

unsafe fn is_caption_drag_area(hwnd: HWND, point: POINT, bounds: RECT) -> bool {
    point.x >= pixels(hwnd, CAPTION_CONTENT_WIDTH)
        && point.x < bounds.right - pixels(hwnd, BUTTON_WIDTH)
        && point.y >= resize_edge(hwnd)
        && point.y < pixels(hwnd, CAPTION_HEIGHT).min(bounds.bottom)
}

unsafe fn caption_menu_point(hwnd: HWND, message: u32, wp: WPARAM, lp: LPARAM) -> Option<POINT> {
    let caption_click = match message {
        WM_NCRBUTTONDOWN | WM_NCRBUTTONUP => wp == HTCAPTION as WPARAM,
        WM_CONTEXTMENU => wp == hwnd as WPARAM && lp != -1,
        _ => false,
    };
    if !caption_click {
        return None;
    }
    let point = screen_point(lp);
    let mut client = point;
    let mut bounds = RECT::default();
    (ScreenToClient(hwnd, &mut client) != 0
        && GetClientRect(hwnd, &mut bounds) != 0
        && is_caption_drag_area(hwnd, client, bounds))
    .then_some(point)
}

pub(super) unsafe fn start_caption_drag(hwnd: HWND) {
    if GetForegroundWindow() != hwnd || GetAsyncKeyState(VK_LBUTTON as i32) >= 0 {
        return;
    }
    let mut screen = POINT::default();
    let mut bounds = RECT::default();
    if GetCursorPos(&mut screen) == 0 || GetClientRect(hwnd, &mut bounds) == 0 {
        return;
    }
    let mut client = screen;
    if ScreenToClient(hwnd, &mut client) == 0
        || client.x < 0
        || client.x >= bounds.right - pixels(hwnd, BUTTON_WIDTH)
        || client.y < resize_edge(hwnd)
        || client.y >= pixels(hwnd, CAPTION_HEIGHT)
    {
        return;
    }
    // The Windows runtime's start_dragging passes a pointer to POINTS.
    // WM_NCLBUTTONDOWN expects the signed screen coordinates packed inline.
    ReleaseCapture();
    PostMessageW(
        hwnd,
        WM_NCLBUTTONDOWN,
        HTCAPTION as WPARAM,
        screen_point_parameter(screen),
    );
}

unsafe fn resize_edge(hwnd: HWND) -> i32 {
    if IsZoomed(hwnd) == 0 && GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME != 0 {
        pixels(hwnd, 4.0)
    } else {
        0
    }
}

unsafe fn webview(hwnd: HWND) -> HWND {
    let class: Vec<u16> = "WRY_WEBVIEW\0".encode_utf16().collect();
    FindWindowExW(hwnd, null_mut(), class.as_ptr(), std::ptr::null())
}

unsafe fn paint_backing(hwnd: HWND, dc: HDC, mut rect: RECT, full_backdrop: impl FnOnce() -> bool) {
    if rect.bottom <= rect.top || rect.right <= rect.left {
        return;
    }
    // A caption-only repaint never needs a synchronous backdrop query.
    let top = pixels(hwnd, CAPTION_HEIGHT);
    if rect.bottom > top && !full_backdrop() {
        rect.bottom = top;
    }
    if rect.bottom > rect.top {
        FillRect(dc, &rect, GetStockObject(BLACK_BRUSH));
    }
}

unsafe fn extend_caption(hwnd: HWND, top: i32) {
    DwmExtendFrameIntoClientArea(
        hwnd,
        &MARGINS {
            // Extend only the native caption. Full-sheet glass also changes
            // DWM's caption composition; the Mica backdrop is owned separately
            // by appearance.rs, not by this frame's margins.
            cyTopHeight: top,
            ..Default::default()
        },
    );
}

unsafe fn refresh(hwnd: HWND, extend: bool) {
    let mut rect = RECT::default();
    if GetClientRect(hwnd, &mut rect) == 0 {
        return;
    }
    let top = pixels(hwnd, CAPTION_HEIGHT);
    if extend {
        extend_caption(hwnd, top);
    }
    // WM_PAINT clears the exposed caption. Don't also request a background erase.
    let strip = RECT {
        bottom: top.min(rect.bottom),
        ..rect
    };
    InvalidateRect(hwnd, &strip, 0);
    let Some(shared) = tooltip_state(hwnd) else {
        return;
    };
    let edge = resize_edge(hwnd);
    let left =
        pixels(hwnd, CAPTION_CONTENT_WIDTH).min((rect.right - pixels(hwnd, BUTTON_WIDTH)).max(0));
    let (bounds, previous) = {
        let state = shared.borrow();
        (state.bounds, state.base_clip)
    };
    if bounds.is_none()
        && previous.is_some_and(|clip| {
            (clip.edge, clip.top, clip.left) == (edge, top, left)
                && clip.right >= rect.right
                && clip.bottom >= rect.bottom
        })
    {
        return;
    }
    let child = webview(hwnd);
    if child.is_null() {
        return;
    }
    // The parent clips its child. Grow in chunks so a delayed WebView resize
    // cannot crop new pixels or require a new region for each drag step.
    let capacity = |size: i32| size.saturating_add(1023) & !1023;
    let right = capacity(rect.right);
    let bottom = capacity(rect.bottom);
    let clip = CaptionClip {
        edge,
        top,
        left,
        right,
        bottom,
    };
    // Windows owns the resize border above the WebView too. Keep the regular
    // left/right/bottom non-client frame, and restore the top resize hit area.
    let region = CreateRectRgn(0, edge, right, bottom);
    let caption = CreateRectRgn(left, 0, right, top);
    if !region.is_null() && !caption.is_null() && CombineRgn(region, region, caption, RGN_DIFF) != 0
    {
        if let Some(bounds) = bounds {
            let tip = tooltip_region(bounds, &rect);
            if !tip.is_null() {
                // Reveal only the caption intersection, preserving resize borders.
                let allowed = CreateRectRgn(0, edge, rect.right, rect.bottom);
                if !allowed.is_null() {
                    CombineRgn(tip, tip, allowed, RGN_AND);
                    CombineRgn(region, region, tip, RGN_OR);
                    DeleteObject(allowed);
                }
                DeleteObject(tip);
            }
        }
        // Ownership transfers only after a successful SetWindowRgn call.
        if SetWindowRgn(child, region, 1) == 0 {
            DeleteObject(region);
        } else {
            shared.borrow_mut().base_clip = bounds.is_none().then_some(clip);
        }
    } else if !region.is_null() {
        DeleteObject(region);
    }
    if !caption.is_null() {
        DeleteObject(caption);
    }
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    message: u32,
    wp: WPARAM,
    lp: LPARAM,
    _: usize,
    data: usize,
) -> LRESULT {
    // Refresh clipping on entry to a modal move/size only if a tooltip had
    // changed the region. Avoid redundant child HWND changes during capture.
    let mut cleared_tooltip = false;
    if matches!(
        message,
        WM_SIZE | WM_MOVE | WM_DPICHANGED | WM_SHOWWINDOW | WM_CANCELMODE | WM_ENTERSIZEMOVE
    ) {
        if let Some(state) = tooltip_state(hwnd) {
            cleared_tooltip = state.borrow_mut().bounds.take().is_some();
        }
    }
    if message == WM_ERASEBKGND || message == WM_PRINTCLIENT {
        let mut rect = RECT::default();
        if message == WM_PRINTCLIENT || GetClipBox(wp as HDC, &mut rect) == 0 {
            GetClientRect(hwnd, &mut rect);
        }
        paint_backing(hwnd, wp as HDC, rect, || {
            crate::appearance::main_backdrop(hwnd) == Some(true)
        });
        return 1;
    }
    if message == WM_PAINT {
        let mut paint = PAINTSTRUCT::default();
        let dc = BeginPaint(hwnd, &mut paint);
        paint_backing(hwnd, dc, paint.rcPaint, || {
            crate::appearance::main_backdrop(hwnd) == Some(true)
        });
        EndPaint(hwnd, &paint);
        return DefSubclassProc(hwnd, message, wp, lp);
    }
    if message == WM_NCCALCSIZE && wp != 0 {
        let params = &mut *(lp as *mut NCCALCSIZE_PARAMS);
        let top = params.rgrc[0].top;
        // Let the OS calculate side/bottom borders and maximized work-area
        // insets. Replace only the caption inset; do not erase WS_CAPTION.
        DefSubclassProc(hwnd, message, wp, lp);
        let dpi = GetDpiForWindow(hwnd).max(96);
        params.rgrc[0].top = top
            + if IsZoomed(hwnd) != 0 {
                GetSystemMetricsForDpi(SM_CYFRAME, dpi)
                    + GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi)
            } else {
                // DWM needs a fully extended top edge to draw its caption
                // controls. Even a one-pixel inset suppresses them on Win11.
                0
            };
        return 0;
    }
    // The clipped caption never reaches the WebView's contextmenu listener.
    // Own the right-button down/up pair so default caption tracking cannot
    // swallow the release. Also handle a directly delivered context message.
    if let Some(point) = caption_menu_point(hwnd, message, wp, lp) {
        if message != WM_NCRBUTTONDOWN {
            show_system_menu(hwnd, point);
        }
        return 0;
    }
    // Include WM_NCMOUSELEAVE so DWM clears hover highlighting correctly.
    let mut result = 0;
    if DwmDefWindowProc(hwnd, message, wp, lp, &mut result) != 0 {
        return result;
    }
    if message == WM_MOVING {
        // Accept the OS drag rectangle unchanged. Wry also notifies WebView2
        // on WM_MOVE, when the parent has actually changed position.
        return 1;
    }
    if message == WM_NCHITTEST {
        let screen = screen_point(lp);
        let mut point = screen;
        let mut bounds = RECT::default();
        if ScreenToClient(hwnd, &mut point) != 0
            && GetClientRect(hwnd, &mut bounds) != 0
            && point.x >= 0
            && point.x < bounds.right
            && point.y >= 0
            && point.y < pixels(hwnd, CAPTION_HEIGHT).min(bounds.bottom)
        {
            // Only the caption needs the synchronous accessibility fallback.
            if let Some(hit) = caption_hit(hwnd, &screen) {
                return hit;
            }
            if point.y >= resize_edge(hwnd) {
                if is_caption_drag_area(hwnd, point, bounds) {
                    return HTCAPTION as LRESULT;
                }
                return DefSubclassProc(hwnd, message, wp, lp);
            }
            if point.x < pixels(hwnd, 8.0) {
                return HTTOPLEFT as LRESULT;
            }
            if point.x >= bounds.right - pixels(hwnd, 8.0) {
                return HTTOPRIGHT as LRESULT;
            }
            return HTTOP as LRESULT;
        }
    }
    if message == WM_NCDESTROY {
        // The large icon borrows Tao's small-icon handle until window teardown.
        SendMessageW(hwnd, WM_SETICON, ICON_BIG as WPARAM, 0);
        RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        if data != 0 {
            drop(Box::from_raw(data as *mut TooltipState));
        }
        return DefSubclassProc(hwnd, message, wp, lp);
    }
    let result = DefSubclassProc(hwnd, message, wp, lp);
    // The DWM margins belong to this HWND and survive hide/show and focus
    // changes. Don't reconfigure composition during an OS transition.
    let extend = matches!(
        message,
        WM_DPICHANGED | WM_DWMCOMPOSITIONCHANGED | WM_THEMECHANGED
    );
    let reveal = (message == WM_SHOWWINDOW && wp != 0)
        || (message == WM_ACTIVATE && wp as u16 != WA_INACTIVE as u16);
    if cleared_tooltip || extend || reveal || (message == WM_SIZE && wp != SIZE_MINIMIZED as usize)
    {
        refresh(hwnd, extend);
    }
    result
}

/// Must run on the HWND's owning UI thread, after the WebView is constructed.
pub unsafe fn install(hwnd: HWND) -> Result<(), String> {
    install_with_webview(hwnd, webview(hwnd))
}

unsafe fn install_with_webview(hwnd: HWND, child: HWND) -> Result<(), String> {
    let mut existing = 0usize;
    if GetWindowSubclass(hwnd, Some(procedure), SUBCLASS, &mut existing) != 0 {
        return Ok(());
    }
    if child.is_null() {
        return Err("Native WebView host is unavailable".into());
    }
    let shared = retained_tooltip_state(child)?;
    shared.borrow_mut().bounds = None;
    shared.borrow_mut().base_clip = None;
    let state = Box::into_raw(Box::new(shared));
    if SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, state as usize) == 0 {
        drop(Box::from_raw(state));
        return Err(std::io::Error::last_os_error().to_string());
    }
    // Tauri supplies ICON_SMALL only. Give the taskbar the same role-specific
    // full-resolution image; Tao owns this handle for the window's lifetime.
    let icon = SendMessageW(hwnd, WM_GETICON, ICON_SMALL as WPARAM, 0);
    if icon != 0 {
        SendMessageW(hwnd, WM_SETICON, ICON_BIG as WPARAM, icon);
    }
    if SetWindowPos(
        hwnd,
        null_mut(),
        0,
        0,
        0,
        0,
        SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
    ) == 0
    {
        RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
        drop(Box::from_raw(state));
        return Err(std::io::Error::last_os_error().to_string());
    }
    refresh(hwnd, true);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::Graphics::Gdi::{
        ClientToScreen, CreateCompatibleDC, CreateDIBSection, DeleteDC, GdiFlush, SelectObject,
        BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS,
    };

    #[test]
    fn caption_messages_pack_signed_screen_coordinates() {
        let value = screen_point_parameter(POINT { x: -640, y: -28 });
        assert_eq!(value as i16 as i32, -640);
        assert_eq!((value >> 16) as i16 as i32, -28);
    }

    #[test]
    fn tooltip_sessions_follow_the_webview_across_native_shells() {
        struct HiddenWindow(HWND);
        impl Drop for HiddenWindow {
            fn drop(&mut self) {
                unsafe { DestroyWindow(self.0) };
            }
        }
        unsafe fn hidden_window(parent: HWND) -> HiddenWindow {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                if parent.is_null() {
                    WS_OVERLAPPEDWINDOW
                } else {
                    WS_CHILD
                },
                0,
                0,
                800,
                600,
                parent,
                null_mut(),
                null_mut(),
                std::ptr::null(),
            );
            assert!(!hwnd.is_null());
            HiddenWindow(hwnd)
        }
        unsafe {
            let mut parent = hidden_window(null_mut());
            let child = hidden_window(parent.0);
            install_with_webview(parent.0, child.0).unwrap();
            let session = tooltip(parent.0, 0, 0, None).unwrap();
            let mut proposed = RECT {
                left: -240,
                top: 80,
                right: 560,
                bottom: 680,
            };
            assert_eq!(
                SendMessageW(
                    parent.0,
                    WM_MOVING,
                    0,
                    (&mut proposed as *mut RECT) as LPARAM
                ),
                1
            );
            assert_eq!(
                (proposed.left, proposed.top, proposed.right, proposed.bottom),
                (-240, 80, 560, 680)
            );
            tooltip(parent.0, session, 10, None).unwrap();
            let shared = tooltip_state(parent.0).unwrap();
            let weak = Rc::downgrade(&shared);
            drop(shared);
            for revision in 11..14 {
                let replacement = hidden_window(null_mut());
                assert_eq!(SetParent(child.0, replacement.0), parent.0);
                drop(parent);
                install_with_webview(replacement.0, child.0).unwrap();
                let state = tooltip_state(replacement.0).unwrap();
                assert!(Rc::ptr_eq(&state, &weak.upgrade().unwrap()));
                assert_eq!(state.borrow().session, session);
                assert_eq!(state.borrow().revision, revision - 1);
                assert!(state.borrow().bounds.is_none());
                tooltip(replacement.0, session, revision - 2, None).unwrap();
                assert_eq!(state.borrow().revision, revision - 1);
                assert_eq!(
                    tooltip(replacement.0, session, revision, None).unwrap(),
                    session
                );
                assert_eq!(state.borrow().revision, revision);
                assert_eq!(IsWindowVisible(replacement.0), 0);
                parent = replacement;
            }
            let layout = super::super::TooltipBounds {
                left: 600.0,
                top: 12.0,
                width: 192.0,
                height: 38.0,
                radius: 12.0,
                viewport_width: 800.0,
                viewport_height: 600.0,
            };
            // Activation changes composition, not the document's tooltip intent.
            for activation in [WA_ACTIVE, WA_INACTIVE, WA_CLICKACTIVE] {
                tooltip_state(parent.0).unwrap().borrow_mut().bounds = Some(layout);
                SendMessageW(parent.0, WM_ACTIVATE, activation as WPARAM, 0);
                assert!(tooltip_state(parent.0).unwrap().borrow().bounds.is_some());
            }
            SendMessageW(parent.0, WM_MOVE, 0, 0);
            assert!(tooltip_state(parent.0).unwrap().borrow().bounds.is_none());
            tooltip(parent.0, session, 14, Some(layout)).unwrap();
            assert!(
                tooltip_state(parent.0).unwrap().borrow().bounds.is_none(),
                "Hidden windows must not reveal tooltip pixels"
            );
            let newer = tooltip(parent.0, 0, 0, None).unwrap();
            assert_ne!(newer, session);
            tooltip(parent.0, session, 100, None).unwrap();
            assert_eq!(tooltip_state(parent.0).unwrap().borrow().revision, 0);
            drop(child);
            drop(parent);
            assert!(
                weak.upgrade().is_none(),
                "Document teardown must release tooltip state"
            );
        }
    }

    #[test]
    fn tooltip_reveal_is_rounded_and_tracks_viewport_scale() {
        use windows_sys::Win32::Graphics::Gdi::PtInRegion;
        unsafe {
            for scale in [1.0, 1.25, 1.5, 2.0] {
                let viewport = RECT {
                    right: (800.0 * scale) as i32,
                    bottom: (600.0 * scale) as i32,
                    ..Default::default()
                };
                let bounds = super::super::TooltipBounds {
                    left: 600.0,
                    top: 12.0,
                    width: 192.0,
                    height: 38.0,
                    radius: 12.0,
                    viewport_width: 800.0,
                    viewport_height: 600.0,
                };
                let caption = (CAPTION_HEIGHT * scale) as i32;
                assert!(overlaps_caption(&bounds, &viewport, caption));
                let mut body = bounds;
                body.top = CAPTION_HEIGHT;
                assert!(!overlaps_caption(&body, &viewport, caption));
                body.top -= 0.5;
                assert!(overlaps_caption(&body, &viewport, caption));
                let region = tooltip_region(bounds, &viewport);
                assert!(!region.is_null());
                assert_ne!(
                    PtInRegion(region, (700.0 * scale) as i32, (25.0 * scale) as i32),
                    0
                );
                assert_eq!(
                    PtInRegion(region, (600.0 * scale) as i32, (12.0 * scale) as i32),
                    0
                );
                assert_eq!(
                    PtInRegion(region, (799.0 * scale) as i32, (25.0 * scale) as i32),
                    0
                );
                DeleteObject(region);
                assert!(tooltip_region(
                    super::super::TooltipBounds {
                        viewport_height: 800.0,
                        ..bounds
                    },
                    &viewport
                )
                .is_null());
            }
        }
    }

    #[test]
    fn extended_caption_sizes_fit_small_work_areas_without_repeated_growth() {
        unsafe {
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                976,
                800,
                null_mut(),
                null_mut(),
                null_mut(),
                std::ptr::null(),
            );
            assert!(!hwnd.is_null());
            struct HiddenWindow(HWND);
            impl Drop for HiddenWindow {
                fn drop(&mut self) {
                    unsafe { DestroyWindow(self.0) };
                }
            }
            let _window = HiddenWindow(hwnd);
            assert_ne!(SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, 0), 0);
            assert_ne!(
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    0,
                    0,
                    976,
                    800,
                    SWP_FRAMECHANGED | SWP_NOZORDER | SWP_NOACTIVATE
                ),
                0
            );
            let dpi = GetDpiForWindow(hwnd).max(96);
            let menu_position = |x, y| {
                let mut point = POINT {
                    x: pixels(hwnd, x),
                    y: pixels(hwnd, y),
                };
                assert_ne!(ClientToScreen(hwnd, &mut point), 0);
                screen_point_parameter(point)
            };
            let caption = menu_position(250.0, 20.0);
            assert!(
                caption_menu_point(hwnd, WM_NCRBUTTONDOWN, HTCAPTION as WPARAM, caption).is_some()
            );
            assert!(
                caption_menu_point(hwnd, WM_NCRBUTTONUP, HTCAPTION as WPARAM, caption).is_some()
            );
            assert!(caption_menu_point(hwnd, WM_CONTEXTMENU, hwnd as WPARAM, caption).is_some());
            assert!(caption_menu_point(hwnd, WM_CONTEXTMENU, hwnd as WPARAM, -1).is_none());
            assert!(caption_menu_point(
                hwnd,
                WM_CONTEXTMENU,
                hwnd as WPARAM,
                menu_position(250.0, 1.0)
            )
            .is_none());
            assert!(caption_menu_point(
                hwnd,
                WM_CONTEXTMENU,
                hwnd as WPARAM,
                menu_position(250.0, 100.0)
            )
            .is_none());
            let scale = dpi as f64 / 96.0;
            let resize = |width: i32, height: i32| {
                // Exercise the same standard-frame conversion used by Tao.
                let mut rect = RECT {
                    right: width,
                    bottom: height,
                    ..Default::default()
                };
                assert_ne!(
                    AdjustWindowRectExForDpi(
                        &mut rect,
                        GetWindowLongW(hwnd, GWL_STYLE) as u32,
                        0,
                        GetWindowLongW(hwnd, GWL_EXSTYLE) as u32,
                        dpi
                    ),
                    0
                );
                assert_ne!(
                    SetWindowPos(
                        hwnd,
                        null_mut(),
                        0,
                        0,
                        rect.right - rect.left,
                        rect.bottom - rect.top,
                        SWP_NOZORDER | SWP_NOACTIVATE
                    ),
                    0
                );
            };
            let bounds = || {
                let mut inner = RECT::default();
                let mut outer = RECT::default();
                assert_ne!(GetClientRect(hwnd, &mut inner), 0);
                assert_ne!(GetWindowRect(hwnd, &mut outer), 0);
                (inner, outer)
            };
            for (width, height) in [(1024, 720), (640, 360)] {
                let (inner, outer) = bounds();
                let client_width = width - ((outer.right - outer.left) - inner.right);
                let client_height = height - ((outer.bottom - outer.top) - inner.bottom);
                resize(client_width, client_height);
                let (_, overflow) = bounds();
                assert!(
                    overflow.bottom > height,
                    "Standard sizing must reproduce the old overflow"
                );
                for _ in 0..3 {
                    let offset = sizing_offset(hwnd).unwrap();
                    assert!(offset.1 > 0.0);
                    // set_min_inner_size re-applies the current client size.
                    let (current, _) = bounds();
                    resize(current.right, current.bottom);
                    resize(
                        client_width - (offset.0 * scale).round() as i32,
                        client_height - (offset.1 * scale).round() as i32,
                    );
                    let (actual, outer) = bounds();
                    assert_eq!((actual.right, actual.bottom), (client_width, client_height));
                    assert_eq!(
                        (outer.left, outer.top, outer.right, outer.bottom),
                        (0, 0, width, height)
                    );
                    assert_eq!(IsWindowVisible(hwnd), 0);
                }
            }
        }
    }

    #[test]
    fn backing_paint_covers_only_the_caption_unless_mica_is_verified() {
        unsafe {
            // Keep the whole check on one thread/process: GDI DC handles cannot
            // be passed to another process via an arbitrary window message.
            let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
            let hwnd = CreateWindowExW(
                0,
                class.as_ptr(),
                std::ptr::null(),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                640,
                480,
                null_mut(),
                null_mut(),
                null_mut(),
                std::ptr::null(),
            );
            assert!(!hwnd.is_null());
            assert_eq!(IsWindowVisible(hwnd), 0);
            let mut bounds = RECT::default();
            assert_ne!(GetClientRect(hwnd, &mut bounds), 0);
            let width = bounds.right;
            let height = bounds.bottom;
            let dc = CreateCompatibleDC(null_mut());
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = null_mut();
            let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
            assert!(!dc.is_null() && !bitmap.is_null() && !bits.is_null());
            let previous = SelectObject(dc, bitmap);
            let pixels =
                std::slice::from_raw_parts_mut(bits.cast::<u32>(), (width * height) as usize);
            pixels.fill(0x7f11aacc);
            assert_ne!(SetWindowSubclass(hwnd, Some(procedure), SUBCLASS, 0), 0);
            for message in [WM_ERASEBKGND, WM_PRINTCLIENT] {
                pixels.fill(0x7f11aacc);
                assert_eq!(SendMessageW(hwnd, message, dc as WPARAM, 0), 1);
                GdiFlush();
                let caption_height = super::pixels(hwnd, CAPTION_HEIGHT).min(height) as usize;
                let split = width as usize * caption_height;
                assert!(
                    pixels[..split].iter().all(|pixel| *pixel == 0),
                    "DWM caption backing must have zero RGB and alpha"
                );
                assert!(
                    pixels[split..].iter().all(|pixel| *pixel == 0x7f11aacc),
                    "Caption painting must not clear the working surface"
                );
            }
            let strip = RECT {
                bottom: super::pixels(hwnd, CAPTION_HEIGHT).min(height),
                ..bounds
            };
            paint_backing(hwnd, dc, strip, || panic!("caption repaint queried DWM"));
            paint_backing(hwnd, dc, bounds, || true);
            GdiFlush();
            assert!(
                pixels.iter().all(|pixel| *pixel == 0),
                "Mica needs a transparent parent below the caption too"
            );
            RemoveWindowSubclass(hwnd, Some(procedure), SUBCLASS);
            SelectObject(dc, previous);
            DeleteObject(bitmap);
            DeleteDC(dc);
            DestroyWindow(hwnd);
        }
    }
}
