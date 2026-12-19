# Task list and menu improvements

- Reduce sorting and allocation work when paging through large task lists.
- Reuse task row elements and align control spacing, status feedback and keyboard focus across windows.
- Refresh retained Windows menus after language changes. Measure labels without copying icon data and skip empty shortcut layouts.

## Verification

- Passed Go tests and vet, locked Rust tests and Clippy on Windows.
- Built the Windows debug application and exercised hidden WebView2 windows, task creation, preview, theme changes, recovery and shutdown.
