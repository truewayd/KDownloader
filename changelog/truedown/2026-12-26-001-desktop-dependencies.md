# TrueDown desktop dependencies

- Update Tauri and the desktop CLI to 2.13.1, the dialog plugin to 2.9.0 and the Linux WebKit bindings to 3.0.0.
- Use the GTK 0.19 upstream macro crate and retain the historical 0.18.2 patch for source verification.
- Refresh the native dependency license inventory for Windows, Linux and macOS.
- Apply the macOS tray template at icon creation and keep the existing WebView profile identifier on Tauri 2.13.

## Verification

- Checked the reviewed patch trees, lockfile sources and checksums.
- Generated native license inventories for Windows x64, Linux x64 and both macOS architectures.
