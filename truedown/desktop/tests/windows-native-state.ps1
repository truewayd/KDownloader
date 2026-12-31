param(
    [ValidateRange(1, 2147483647)][int]$ProcessId,
    [switch]$EndFixtureSession,
    [switch]$VisibilityOnly,
    [switch]$Server
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public sealed class TrueDownWindowState {
    public string handle;
    public string title;
    public bool visible;
    public bool foreground;
    public bool caption;
    public bool resizable;
    public bool minimizable;
    public bool maximizable;
    public int clientTopInset;
    public int[] clientSize;
    public int[] captionHits;
    public bool captionExcludedFromWebView;
    public bool webViewCoversContent;
    public int captionDragHit;
    public bool captionDragExcludedFromWebView;
    public int topResizeHit;
    public int dpi;
    public int iconWidth;
    public int iconHeight;
    public bool taskbarIconMatchesWindow;
    public string iconPixels;
    public int darkResult;
    public int dark;
    public int backdropResult;
    public int backdrop;
    public int legacyMicaResult;
    public int legacyMica;
}

public static class TrueDownNativeState {
    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int left, top, right, bottom; }
    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int x, y; }
    [StructLayout(LayoutKind.Sequential)]
    private struct ICONINFO { public bool isIcon; public uint xHotspot, yHotspot; public IntPtr mask, color; }
    [StructLayout(LayoutKind.Sequential)]
    private struct BITMAP { public int type, width, height, widthBytes; public ushort planes, bitsPixel; public IntPtr bits; }
    private delegate bool EnumWindow(IntPtr window, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindow callback, IntPtr parameter);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int length);
    [DllImport("user32.dll")]
    private static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out RECT rectangle);
    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr window, out RECT rectangle);
    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr window, ref POINT point);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr awareness);
    [DllImport("user32.dll")]
    private static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, UIntPtr wparam, IntPtr lparam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")]
    private static extern bool GetIconInfo(IntPtr icon, out ICONINFO information);
    [DllImport("gdi32.dll")]
    private static extern int GetObjectW(IntPtr value, int size, out BITMAP bitmap);
    [DllImport("gdi32.dll")]
    private static extern int GetBitmapBits(IntPtr value, int count, byte[] bits);
    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr value);
    [StructLayout(LayoutKind.Sequential)]
    private struct TITLEBARINFOEX {
        public uint size;
        public RECT title;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public uint[] states;
        [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)] public RECT[] rects;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string className, string title);
    [DllImport("user32.dll")]
    private static extern bool ScreenToClient(IntPtr window, ref POINT point);
    [DllImport("gdi32.dll")]
    private static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("user32.dll")]
    private static extern int GetWindowRgn(IntPtr window, IntPtr region);
    [DllImport("gdi32.dll")]
    private static extern bool PtInRegion(IntPtr region, int x, int y);
    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    public static void EndFixtureSession(uint processId) {
        IntPtr window = IntPtr.Zero;
        while ((window = FindWindowExW(IntPtr.Zero, window, "Tao Thread Event Target", null)) != IntPtr.Zero) {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != processId) continue;
            // Target only this fixture. A successful exit destroys the receiver.
            IntPtr result;
            SendMessageTimeoutW(window, 0x0016, new UIntPtr(1), IntPtr.Zero, 2, 20000, out result);
            return;
        }
        throw new InvalidOperationException("Missing fixture event target");
    }

    private static int FrameHit(IntPtr window, POINT point) {
        var position = new IntPtr((point.x & 0xffff) | ((point.y & 0xffff) << 16));
        IntPtr hit;
        if (SendMessageTimeoutW(window, 0x0084, UIntPtr.Zero, position, 2, 1000, out hit) == IntPtr.Zero)
            throw new InvalidOperationException("Cannot hit-test the native frame");
        return hit.ToInt32();
    }

    public static TrueDownWindowState[] Read(uint processId, bool visibilityOnly) {
        // Match the app's physical coordinate space across mixed-DPI monitors.
        var previousAwareness = SetThreadDpiAwarenessContext(new IntPtr(-4));
        var states = new List<TrueDownWindowState>();
        try { EnumWindows((window, parameter) => {
            uint process;
            GetWindowThreadProcessId(window, out process);
            if (process != processId) return true;
            var title = new StringBuilder(1024);
            GetWindowText(window, title, title.Capacity);
            if (FindWindowExW(window, IntPtr.Zero, "WRY_WEBVIEW", null) == IntPtr.Zero) return true;
            if (visibilityOnly) {
                states.Add(new TrueDownWindowState {
                    handle = window.ToInt64().ToString("x"),
                    title = title.ToString(),
                    visible = IsWindowVisible(window)
                });
                return true;
            }
            var state = new TrueDownWindowState {
                handle = window.ToInt64().ToString("x"),
                title = title.ToString(),
                visible = IsWindowVisible(window),
                foreground = GetForegroundWindow() == window,
                caption = (GetWindowLong(window, -16) & 0x00c00000) == 0x00c00000,
                resizable = (GetWindowLong(window, -16) & 0x00040000) != 0,
                minimizable = (GetWindowLong(window, -16) & 0x00020000) != 0,
                maximizable = (GetWindowLong(window, -16) & 0x00010000) != 0,
                dpi = (int)GetDpiForWindow(window),
            };
            RECT bounds;
            var origin = new POINT();
            if (!GetWindowRect(window, out bounds) || !ClientToScreen(window, ref origin))
                throw new InvalidOperationException("Cannot read native frame geometry");
            state.clientTopInset = origin.y - bounds.top;
            RECT client;
            if (!GetClientRect(window, out client)) throw new InvalidOperationException("Cannot read native client size");
            state.clientSize = new int[] { client.right - client.left, client.bottom - client.top };
            var caption = new TITLEBARINFOEX { size = (uint)Marshal.SizeOf(typeof(TITLEBARINFOEX)), states = new uint[6], rects = new RECT[6] };
            var memory = Marshal.AllocHGlobal((int)caption.size);
            var region = CreateRectRgn(0, 0, 0, 0);
            try {
                Marshal.StructureToPtr(caption, memory, false);
                IntPtr ignored;
                if (SendMessageTimeoutW(window, 0x033f, UIntPtr.Zero, memory, 2, 1000, out ignored) == IntPtr.Zero)
                    throw new InvalidOperationException("Cannot read native caption accessibility geometry");
                caption = (TITLEBARINFOEX)Marshal.PtrToStructure(memory, typeof(TITLEBARINFOEX));
                var child = FindWindowExW(window, IntPtr.Zero, "WRY_WEBVIEW", null);
                state.captionExcludedFromWebView = child != IntPtr.Zero && GetWindowRgn(child, region) > 0;
                state.webViewCoversContent = state.captionExcludedFromWebView
                    && PtInRegion(region, client.right - 1, client.bottom - 1)
                    && PtInRegion(region, 0, client.bottom - 1);
                var hits = new List<int>();
                foreach (var index in new int[] { 2, 3, 5 }) {
                    var rectangle = caption.rects[index];
                    var point = new POINT { x = (rectangle.left + rectangle.right) / 2, y = (rectangle.top + rectangle.bottom) / 2 };
                    hits.Add(FrameHit(window, point));
                    if (rectangle.right <= rectangle.left || rectangle.bottom <= rectangle.top || !ScreenToClient(child, ref point) || PtInRegion(region, point.x, point.y))
                        state.captionExcludedFromWebView = false;
                }
                state.captionHits = hits.ToArray();
                var captionContent = (int)Math.Ceiling(216 * state.dpi / 96.0);
                var captionButtons = (int)Math.Ceiling(144 * state.dpi / 96.0);
                if (client.right > captionContent + captionButtons) {
                    var x = origin.x + (captionContent + client.right - captionButtons) / 2;
                    var drag = new POINT { x = x, y = origin.y + (int)Math.Ceiling(20 * state.dpi / 96.0) };
                    state.captionDragHit = FrameHit(window, drag);
                    state.captionDragExcludedFromWebView = ScreenToClient(child, ref drag) && !PtInRegion(region, drag.x, drag.y);
                    state.topResizeHit = FrameHit(window, new POINT { x = x, y = origin.y + 1 });
                }
            } finally { Marshal.FreeHGlobal(memory); DeleteObject(region); }
            IntPtr icon;
            ICONINFO information;
            if (SendMessageTimeoutW(window, 0x007f, UIntPtr.Zero, IntPtr.Zero, 2, 1000, out icon) != IntPtr.Zero
                && icon != IntPtr.Zero && GetIconInfo(icon, out information)) {
                try {
                    BITMAP bitmap;
                    if (GetObjectW(information.color, Marshal.SizeOf(typeof(BITMAP)), out bitmap) != 0) {
                        state.iconWidth = bitmap.width;
                        state.iconHeight = bitmap.height;
                        var pixels = new byte[bitmap.widthBytes * bitmap.height];
                        if (GetBitmapBits(information.color, pixels.Length, pixels) == pixels.Length) {
                            using (var hash = System.Security.Cryptography.SHA256.Create()) {
                                state.iconPixels = Convert.ToBase64String(hash.ComputeHash(pixels));
                            }
                        }
                    }
                } finally {
                    // GetIconInfo owns these copies; the HWND still owns HICON.
                    if (information.color != IntPtr.Zero) DeleteObject(information.color);
                    if (information.mask != IntPtr.Zero) DeleteObject(information.mask);
                }
            }
            IntPtr largeIcon;
            state.taskbarIconMatchesWindow = icon != IntPtr.Zero
                && SendMessageTimeoutW(window, 0x007f, new UIntPtr(1), IntPtr.Zero, 2, 1000, out largeIcon) != IntPtr.Zero
                && largeIcon == icon;
            state.darkResult = DwmGetWindowAttribute(window, 20, out state.dark, 4);
            state.backdropResult = DwmGetWindowAttribute(window, 38, out state.backdrop, 4);
            state.legacyMicaResult = DwmGetWindowAttribute(window, 1029, out state.legacyMica, 4);
            states.Add(state);
            return true;
        }, IntPtr.Zero);
        } finally {
            if (previousAwareness != IntPtr.Zero) SetThreadDpiAwarenessContext(previousAwareness);
        }
        return states.ToArray();
    }
}
'@

if ($EndFixtureSession) {
    if ($ProcessId -lt 1) { throw 'ProcessId is required' }
    $shell = Get-Process -Id $ProcessId
    $coreId = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId AND Name='truedown-core.exe'").ProcessId
    $core = Get-Process -Id $coreId
    $engineId = (Get-CimInstance Win32_Process -Filter "ParentProcessId=$coreId AND Name='aria2c.exe'").ProcessId
    $engine = Get-Process -Id $engineId
    # Retain the process handles so exit timestamps survive PID reuse.
    $null = $shell.Handle, $core.Handle, $engine.Handle
    [TrueDownNativeState]::EndFixtureSession($ProcessId)
    if (!$shell.WaitForExit(5000) -or !$core.WaitForExit(5000) -or !$engine.WaitForExit(5000)) {
        throw 'Session end left a fixture process running'
    }
    if ($core.ExitTime -gt $shell.ExitTime -or $engine.ExitTime -gt $shell.ExitTime) {
        throw 'Desktop exited before the owned core and engine'
    }
} elseif ($Server) {
    [Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
    [Console]::WriteLine('ready')
    while ($null -ne ($line = [Console]::ReadLine())) {
        try {
            $request = $line | ConvertFrom-Json
            if ($request.processId -lt 1 -or $request.processId -gt 2147483647) { throw 'Invalid fixture process' }
            [Console]::WriteLine((ConvertTo-Json -InputObject @([TrueDownNativeState]::Read([uint32]$request.processId, [bool]$request.visibilityOnly)) -Compress))
        } catch { [Console]::WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress)) }
    }
} else {
    if ($ProcessId -lt 1) { throw 'ProcessId is required' }
    ConvertTo-Json -InputObject @([TrueDownNativeState]::Read([uint32]$ProcessId, [bool]$VisibilityOnly)) -Compress
}
