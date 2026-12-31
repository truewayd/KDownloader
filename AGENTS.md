# KDownloader Agent Guide

Last reviewed: 2026-10-14

This file is the current engineering contract for the extension. Historical release notes live in `changelog/`; do not append dated entries here.

## Project Shape

This repository is a monorepo containing KDownloader and TrueDown. KDownloader is a dependency-free Chrome Manifest V3 extension. Runtime code is plain JavaScript and CSS; background code uses ES modules and the content/page scripts are load-order-sensitive classic scripts.

```text
background/             MV3 service-worker modules and RPC handlers
sync-worker/            Relay v3 API and optional Cloudflare reference implementation
content/                site actions, shared content helpers/UI, route watcher
shared/                 canonical UI component runtime, i18n, page primitives, icons
popup/                  minimal daily-use popup and search helper
settings.html/.css/.js  advanced options page
injected/               page-context creator-cache bridge
icons/                  extension icons
tests/                  Node test runner and Python migration tests
tools/                  clean build and changelog selection scripts
changelog/              dated release notes and historical archive
manifest.json           permissions and content-script order
truedown/               TrueDown Go core/CLI, Tauri desktop, shared web UI, platform resources, tests and builds
```

Do not edit `dist/` by hand. It is generated and ignored.

## Extension Runtime

Read the [KDownloader extension contract](docs/kdownloader-agent-contract.md) before changing API handling, content script order, shared UI, popup and settings behavior, or storage.

History source identities must never fork beyond exactly two namespaces (`default` and `coomerfans`). History file imports and Gist downloads only add missing post identities. Preserve local records on conflict and keep explicit history clearing separate.

History sync is optional and end-to-end encrypted. Request only the selected HTTPS origin at connection time. Keep device tokens, recovery keys and deployment IDs outside distributable files. Validate the Worker protocol with `node --test tests/historySync.test.mjs tests/db.test.mjs`. Deploy the Relay independently of extension releases from a directory without private files. Serve only Relay v3. Use sync-worker/schema.sql for new databases and sync-worker/migrate-v3.sql exactly once for existing v2 databases. Preserve the vault epoch, sequence, identities, encrypted envelopes and credentials.

History sync uses a device-local choice of off, manual plaintext Gist or encrypted Relay. Enforce the choice in privileged handlers. A connected Relay takes priority over the legacy Gist flag. Keep `sync-worker/` independently deployable from the Cloudflare button and check protocol limits against the client.

Treat `kdr-` import codes as secrets. Keep import and generation local and preserve the manual Relay connection path. Verify client and offline generator compatibility with `node --test tests/relayCode.test.mjs`.

Keep the local Relay identity index scoped to the origin, epoch and key ID. Journal new identities in the history transaction even while disconnected. Only reuse a completed checkpoint after a fresh authenticated probe. Invalidate cached buckets on generation or scope changes and keep all reserved sessions inaccessible to import RPCs.

When both sides advance, replay local additions and pull from the verified checkpoint in the same Relay exchange. Never advance the cursor to the probe tip before merging the returned changes. Exclude already received envelopes from journal replay.

Keep Relay upload guards and the returned page in one D1 transaction. Pin paged reads to the first observed tip. Share sync status reads and localized actions between the popup and settings, and preserve the popup's 360px width.

Generate the shared select indicator through `truedown/tools/generate-icons.mjs`. Keep the system control visible in forced colors.

## TrueDown Runtime

Read the [TrueDown agent contract](docs/truedown-agent-contract.md) before changing TrueDown runtime, desktop, release behavior, or shared extension integration. It contains the existing runtime, packaging and platform requirements.

Verify Windows update recovery with `node tests/windows-update.mjs --build` in `truedown/desktop`. The hosted release job also runs the newly built installer and its schema-3 manifest through the updater before uploading artifacts.

Scope automatic restart retries to the verified stage. Keep explicit checks and restarts available during the wait and surface manual recovery for previously rolled-back builds.

## Build And Release
- `manifest.json` is the single source for KDownloader's three-component `MAJOR.MINOR.PATCH` product version. Bump it deliberately for user-visible releases: major for incompatible changes, minor for backward-compatible features, and patch for backward-compatible fixes. Do not duplicate the product version in `package.json` or another source file.
- `tools/read-extension-version.ps1` validates and returns that product version. `tools/build-extension.ps1` creates a clean unpacked directory (normally `dist/KDownloader`) containing runtime files only; release builds append the bounded GitHub run number as Chrome's fourth numeric version component and add a display-only `version_name` in the staged manifest. It rejects invalid versions, Python artifacts, underscore-prefixed reserved paths other than `_locales`, and reparse points in runtime inputs or recursively cleaned output trees.
- KDownloader release archives, artifact names, tags, and release titles include both the product version and monotonic build number. A checked-in manifest version must never remain at a placeholder such as `1.0.0` across unrelated releases.
- `package.json` is developer-only metadata (`npm test`, `npm run test:python`, `npm run version:check`, and `npm run build`) and is not copied into the extension build.
- Product-specific release notes are required in `changelog/kdownloader/YYYY-MM-DD-NNN-short-slug.md` or `changelog/truedown/YYYY-MM-DD-NNN-short-slug.md`. Changes affecting both products require one note in each directory. Increment the zero-padded daily sequence; `tools/read-latest-changelog.ps1 -Product KDownloader|TrueDown` selects the newest dated non-reparse-point note for that product and writes `release-notes.md` without following a reparse-point input or existing output.
- `.github/workflows/publish-extension.yml` builds, archives, uploads, and publishes a release whose body is read from that latest changelog file. Keep the filename date prefix sortable and do not rely on GitHub-generated notes for project changes. Source-contract tests must accept both LF and CRLF checkouts; vendored source and notice integrity checks retain their exact byte hashes.
- KDownloader and TrueDown releases are path-scoped. KDownloader changes publish through `publish-extension.yml`; `truedown/**` changes publish through `publish-truedown.yml`. A commit that changes both products publishes both releases.
- TrueDown platforms publish independently to one numbered release after their own build and native checks. Serialize asset writes per build. Keep Unix-first releases public as prereleases until the Windows installer, ZIP and both update manifests are verified. For historical backfills use the original tag commit and release ID, upload missing assets only and preserve existing downloads.

## Verification

Run the focused test first, then the full suite:

```text
npm run ui:check
npm test
python -m unittest tests/migrate_history_json_test.py
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/build-extension.ps1
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/read-latest-changelog.ps1 -Product KDownloader -OutputFile release-notes.md
cd truedown
go test ./...
go vet ./...
pwsh -NoProfile -ExecutionPolicy Bypass -File tools/prepare-wsl-tests.ps1
wsl -d Ubuntu -- bash tools/run-linux-tests.sh dist/wsl2/tests
wsl -d Ubuntu -- bash tools/smoke-linux.sh dist/wsl2/truedown-core
```

When UI or content code changes, also verify:

- the real Chrome action popup in both color schemes, preserving the configured width;
- settings at desktop and mobile widths with no horizontal overflow or action-bar overlap;
- Kemono, Pawchive, Cum.st, CoomerFans, and Favorites reinjection after history navigation/HTMX swaps;
- keyboard focus, reduced motion, loading/progress, success/error/reset states, modal focus trapping, and duplicate-render idempotency;
- backend slow/failure paths, native fallback confirmation/cancellation, and absence of premature history writes.

## Editing Rules

- Prefer async/await, structured parsers, centralized network/download/DB boundaries, and small focused modules.
- Use `apply_patch` for manual edits. Keep comments short and explain only non-obvious logic.
- Preserve unrelated user changes in a dirty worktree. Never reset or checkout files to discard work you did not make.
- Keep new files ASCII unless the existing file format requires another charset.
- Update `manifest.json`, this guide's current contract, tests, and a dated `changelog/` file whenever a change affects runtime APIs, injection order, permissions, storage, or release behavior.

## Temporary Outputs

Use a registered `work/runs/` directory for one-off builds, test profiles, downloaded validation fixtures, and smoke outputs. Record the task owner, original creation time, 14-day review date, and retention reason if needed. Keep toolchains, reusable build/target caches, release bundles, and acceptance evidence in their existing governed locations. Check legacy run directories for embedded toolchains or working copies before moving anything.
