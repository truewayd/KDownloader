# KDownloader monorepo

<p align="center">
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <img src="icons/kdownloader-logo.svg" width="112" alt="KDownloader logo"><br>
      <strong>KDownloader</strong><br>
      Chrome MV3 creator-content toolkit
    </td>
    <td align="center" width="50%">
      <img src="truedown/web/truedown-logo.svg" width="112" alt="TrueDown logo"><br>
      <strong>TrueDown</strong><br>
      Cross-platform native download manager
    </td>
  </tr>
</table>

This repository hosts two independently developed and released projects. KDownloader lives at the repository root; TrueDown lives under `truedown/`.

## KDownloader

KDownloader is a dependency-free Chrome Manifest V3 extension for discovering, collecting, and downloading creator content.

### Highlights

- Adds post and creator downloads to Kemono, Coomer, Pawchive, Cum.st, and CoomerFans, with favorites flags on Kemono and Coomer.
- For Cum.st, search from the popup or paste `https://cum.st/creators/<service>/<id>` into Creator Fetch for incremental, full, or links-only processing (up to 10,000 posts). The page action uses the displayed creator's post cards. Matching Coomer posts share download history. Watch and DMs remain Pawchive-only.
- Provides Creator Fetch modes for incremental downloads, full fetches, external-link exports, and Pawchive DM exports.
- Download history supports paged export. File imports and Gist downloads add missing posts and report added and skipped counts. Matching source, service, creator and post IDs preserve the local record. Duplicate identities within a file reject the import without changing local history.
- Watches Pawchive creators for updates and supports manual or scheduled checks.
- Dispatches to loopback-only AB-compatible or Gopeed backends, with an explicit Chrome-download fallback after total failure.
- Provides off, Engineering-group and custom suffix filters for supported site media. Optional authenticated synchronization reads TrueDown's shared MEGA, Dropbox and Google Drive folder filter into KDownloader, without overwriting TrueDown. Also includes external-link filtering, creator search caches, and optional GitHub Gist sync.
- Keeps backend and Gist secrets in local-only extension storage.

### History sync

In KDownloader 3.11 and later, choose **Off**, **GitHub Gist** or **Relay** in Advanced settings. The choice applies immediately to this device. Disconnect an active Relay before switching. If an older profile has both enabled, the connected Relay takes priority.

| Method | How it works | What the server stores |
| --- | --- | --- |
| GitHub Gist | Manual upload or download from settings or the popup. Leave the ID blank for the first upload. Upload replaces the snapshot. | Plaintext history |
| [Relay](#relay) | Automatically merges missing posts on connection, after downloads and every five minutes. | Encrypted records and opaque identifiers |

Once connected, the popup shows the last successful Relay sync, pending uploads and any scheduled retry. Select **Sync now** to run a check or follow the settings shortcut to review a connection. Settings and the popup show the current Gist step or Relay counts. A pull with an unknown total shows how many records have arrived. Imports preserve existing local records. File exports contain plaintext history.

### Relay

Any HTTPS service implementing the [Relay v3 API](sync-worker/API.md) can sync KDownloader history. In **Advanced settings → History sync → Relay**, paste your device's `kdr-` import code, verify the displayed Relay origin, then select **Connect and sync**. The extension adds `/v3/history` automatically.

The import code contains the Relay address, device token and shared recovery key. **Treat it like a password.** Its checksum detects copying errors. It does not encrypt the code or authenticate the provider. Use a separate code for each device. KDownloader decodes it locally and sends only the device token for authentication.

Already have credentials? Choose **Manual entry** and fill in all three fields. Before connecting, you can select **Copy device import code** for your private backup. Connected devices cannot export the original recovery key.

**Updating Relay v3** only takes a Worker code deployment. Keep the D1 database, binding, secrets and device credentials. The reference Worker now uploads additions and returns the next page in a single transaction.

**Migrating from Relay v2** requires KDownloader 4.0 or later on every device. Back up D1, apply [the v2 migration](sync-worker/migrate-v3.sql) once, then deploy the v3 server with the existing DB and secret as described in [SETUP.txt](sync-worker/SETUP.txt). Keep your credentials and existing import codes.

KDownloader keeps a local index of 256 identity groups and a checkpoint after each completed sync. Reconnecting to the same Relay with no changes needs just one authenticated probe. With a valid checkpoint, the next request uploads offline additions and pulls newer records together. Larger changes continue in pages. If both devices added the same post, the Relay keeps the first envelope and each device keeps its local status. When a checkpoint cannot be reused, populated stores compare group hashes to find missing records.

Disconnecting clears the device token and derived keys. The local index, checkpoint and offline additions remain available for reconnection. Clearing history or changing the Relay address, vault epoch or key ID invalidates the index. The first sync after upgrading can take longer while the index is built. The Relay v3 server needs no changes.

#### Deploy the reference Relay on Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/truewayd/KDownloader/tree/main/sync-worker)

The [GPL-3.0 source](sync-worker/) includes the [Worker](sync-worker/worker.js), [D1 schema](sync-worker/schema.sql) and [local key generator](sync-worker/provision.mjs). The [Cloudflare deployment wizard](https://developers.cloudflare.com/workers/platform/deploy-buttons/) copies just this directory to your Git account. You need a Cloudflare account and a connected Git provider.

1. **Generate credentials locally once.** From the repository root, run the following with Node.js 24. Use a new private directory outside the checkout. Reuse the original credentials for an existing vault.

   ```sh
   mkdir ../kd-relay-private
   node sync-worker/provision.mjs ../kd-relay-private
   ```

2. **Click Deploy to Cloudflare.** Choose a new Worker and a new D1 database bound as `DB`. Paste **only the contents of `device-keys.txt`** into the `DEVICE_KEYS` secret. It contains token hashes, a vault name and a key identifier. Never paste the device tokens or recovery key into Cloudflare. Keep the build command empty and the deploy command as `npm run deploy` to initialize D1 and publish the Worker.
3. **Create device import codes locally.** Substitute your deployed HTTPS origin without a path. This also works with an existing private directory from step 1. No credential rotation or redeployment is needed.

   ```sh
   node sync-worker/import-codes.mjs ../kd-relay-private https://relay.example.com
   ```

   Use `device-1-kdr.txt` on one device and `device-2-kdr.txt` on the other. Never submit these codes to the deployment wizard. For manual setup, use the matching `device-1.txt` or `device-2.txt` and the same `recovery-key.txt`.
4. **Verify and back up.** Wait for **Synced**. Back up the recovery key separately. Clearing local history disconnects Relay. Reconnecting can restore missing records. The server cannot recover a lost key.

If the wizard skips the secret, add `DEVICE_KEYS` as a Worker secret and redeploy. A 401 response at `/v3/history` without a token is expected. See [manual Wrangler setup and device revocation](sync-worker/SETUP.txt) for troubleshooting. The server sees request timing, record counts and sizes. Revoking a token blocks future requests but cannot erase local copies.

### Build and load

Requirements:

- Google Chrome or another Chromium browser with Manifest V3 support
- Node.js for tests
- PowerShell 7 for the clean build script

```powershell
npm test
npm run test:python
npm run build
```

The unpacked extension is written to `dist/KDownloader`. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select that directory.

### Configuration notes

- Advanced settings are available from the extension popup.
- Backend hosts are limited to `localhost` and `127.0.0.1`.
- API keys are optional unless the selected backend requires one.
- Restoring defaults preserves IndexedDB history and the Pawchive Watch list.
- The generated `dist/` directory is build output and should not be edited manually.

## TrueDown

<p align="center">
  <img src="truedown/web/truedown-logo.svg" width="96" alt="TrueDown logo">
</p>

TrueDown combines a Go download core with a Tauri desktop for Windows, Linux and macOS. The native interface, command-line client and browser integrations share the same aria2 queue, configuration and task database.

### Highlights

- Listens on `127.0.0.1:15151` by default for CLI and extension APIs only; the interface is bundled with Tauri.
- Provides a download window and categorized settings with integrated logs and About, retaining settings drafts when reopened. Uses native system window buttons, configurable file-group icons and system/custom/direct proxy choices.
- Supports optional login startup, platform styling and native tray controls; Windows uses Mica and DPI-specific tray rasters, while macOS uses system materials and a Retina template icon.
- Provides a desktop task view for creating, filtering, paging, column sorting, pausing, resuming, retrying, opening, and removing tasks, including whole-queue controls.
- Automatically groups files as images, video, music, archives, applications, documents, engineering files, or Other. Settings > File groups supports custom groups and editable suffix lists; the task-status dropdown combines with group and search filters. Updating suffixes reclassifies existing tasks without moving downloaded files.
- Opens a task's information and settings pages from its filename. Shows size, progress, speed, remaining time and diagnostics; supports per-task speed, connection and retry settings with retained drafts.
- Keeps download creation compact and inherits resolver behavior from application settings. Dropbox shared folders use a persisted direct-archive or bounded-expansion default with optional filtering; API clients retain explicit per-request overrides.
- Ships Dropbox and Google Drive with embedded resolver-component baselines; each can be enabled independently or hot-updated from a bounded declarative package without replacing TrueDown.
- Keeps component protocol profiles under the TrueDown data directory, reports their version and SHA-256 digest, and can immediately restore the embedded baseline from the dashboard.
- Resolves public Google Drive files, large-file confirmation pages, recursive folders, and Docs/Sheets/Slides exports without a Google Developer API key.
- Resolves public MEGA files and folders with an independent Go module. Folder mode generates a verified local ZIP or independent files with their hierarchy; aria2 owns ciphertext transfer and resume. Expanded MEGA, Dropbox and Google Drive files share one user suffix filter, including the chosen Google document export extension.
- Lists open-source dependencies and protocol references in About with pinned links and complete licenses, including the native dependency inventory generated during packaging.
- Persists the aria2 simultaneous-download limit, defaults it to 3, and applies changes immediately.
- Bounds queue admission, request sizes, batch operations, filenames, folders, headers, and aria2 options.
- Supports optional API Key authentication and requires authentication plus TLS for non-loopback listeners.
- Implements AB Download Manager's HTTP browser-integration fallback endpoints on the same listener.
- Persists task state in SQLite and keeps sensitive request headers out of dashboard snapshots.
- Removes active partial data only after aria2 confirms the task state; removing completed records preserves downloaded files.

### Build and run

Requirements:

- Windows, Linux or macOS with the corresponding [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
- Go 1.26.4 or a compatible newer toolchain
- Node.js 22 or newer and Rust 1.98.1
- The reviewed bundled Windows aria2, or an installed aria2 on Linux/macOS

```powershell
Set-Location truedown
go test ./...
go vet ./...
npm ci --prefix desktop
pwsh -NoProfile -ExecutionPolicy Bypass -File build.ps1
```

Windows users install the `TrueDown-build-N-windows-amd64-setup.exe` asset from [TrueDown releases](https://github.com/truewayd/KDownloader/releases). The current-user installer includes the core, CLI, stable aria2 and notices, creates shortcuts, and handles missing WebView2. Local builds write a `TrueDown-dev-windows-amd64-setup.exe` installer under `truedown/dist/` and the unpacked application under `truedown/dist/TrueDown`. Every release retains a compatibility ZIP and schema-2 manifest so old native clients can migrate automatically even after skipping releases. After migration, automatic updates use only the setup executable and schema-3 manifest. Pre-native single-executable clients still require a complete native installation.

Windows checks the app and NEXT engine independently. Pause or resume transfers from the sidebar. Open Settings to review progress, retry, or restart to install. Checking the same build again reuses a verified stage and downloads a fresh copy if a file is missing or corrupt. If the new app fails to start, TrueDown restores the previous version and shows the reason in Settings. See [update downloads](truedown/docs/update-downloads.md).

Linux builds use `bash truedown/build-unix.sh linux <amd64|arm64>` on the matching host. macOS builds use `bash truedown/build-unix.sh darwin arm64` on Apple Silicon only. See [desktop development and packaging](truedown/desktop/README.md).

```text
TrueDown --background                 Start the desktop in the tray
truedown-core serve                   Run an independent foreground service
truedown-cli --json status            Inspect the running service
truedown-cli add https://example.com/file.zip
truedown-cli paths                    Inspect this profile's storage paths
truedown-cli exit                     Stop the service
```

Use `--data-dir` or `TRUEDOWN_DATA_DIR` to select an explicit profile; connection addresses use `--endpoint` or `TRUEDOWN_ADDR`. CLI credentials come from the profile's token file or `TRUEDOWN_API_TOKEN`. The HTTP service provides APIs only: webpage and static asset requests return 404. Use the TrueDown desktop application for the graphical interface. API Key authentication uses `X-Api-Key`; browser session cookies are no longer issued or accepted.

Windows defaults to `%LOCALAPPDATA%/TrueDown/{config,data,state,logs,cache}`. macOS uses Application Support for durable data and the standard Library Logs/Caches directories. Linux follows XDG configuration, data, state and cache directories. One versioned profile manifest owns these roles. Recognized portable profiles remain at their existing root; migration retains a backup and preserves download paths.

Numbered Windows native releases update and roll back the complete shell/core/CLI and notice set. The first migration from the legacy browser package requires exiting it and running the native installer. Independent services and Linux/macOS installations replace the full package through their deployment owner. macOS uses ad-hoc signing unless CI publishing credentials are configured; macOS runtime acceptance has not been performed locally. See the [architecture and verification scope](docs/truedown-core-and-tauri.md).

For a remote listener, configure a specific interface with `TRUEDOWN_ADDR`, opt in with `TRUEDOWN_ALLOW_REMOTE=1`, enable API Key authentication, and provide `TRUEDOWN_TLS_CERT` and `TRUEDOWN_TLS_KEY`. Wildcard binds are rejected.

## Repository map

```text
background/       KDownloader service worker and RPC handlers
sync-worker/      Relay v3 API, reference server and deployment template
content/          Site integration, shared content UI, and route watching
popup/            Daily-use extension popup
shared/           Extension-page UI primitives, i18n, and icon sprite
tests/            Node and Python tests
tools/            Extension build and release-note scripts
truedown/         TrueDown Go core, CLI, Tauri desktop, and platform builds
changelog/        Path-scoped release notes
```

## Full verification

```powershell
npm test
python -m unittest tests/migrate_history_json_test.py
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/build-extension.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/read-latest-changelog.ps1 -Product KDownloader -OutputFile release-notes.md

Set-Location truedown
go test ./...
go vet ./...
```

## Releases

KDownloader and TrueDown use path-scoped GitHub Actions workflows and independent version tags. A commit that changes both product paths can publish both releases.

## License

See [LICENSE](LICENSE).
