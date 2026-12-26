# KDownloader 3.11.0

- Choose GitHub Gist, Relay or Off independently on each device. A connected Relay takes priority when upgrading from a profile with both services enabled.
- Paste a device-specific `kdr-` code, check the displayed Relay address and connect. Create codes offline from existing credentials or copy one from the manual form before connecting. Keep codes private because they include the recovery key.
- Follow Gist transfer stages and Relay record progress in settings and the popup. The first Gist upload now fills in the new ID immediately.
- Connect to any compatible Relay v2 service or deploy the open-source reference server using the Cloudflare button in either README. Generate device credentials locally and back up the recovery key separately.

## Verification

- Verified offline code compatibility, damaged code rejection, destination previews, denied permissions and credential handling.
- Checked provider conflicts, local history preservation, progress counters and interrupted transfers.
- Exercised settings and the 360px action popup in light and dark Chromium profiles using synthetic history and simulated network responses.
- Bundled the isolated Relay with Wrangler and applied the schema twice to local D1.
