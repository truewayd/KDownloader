# KDownloader 4.1.0

- Reconnect to an unchanged Relay with a single authenticated probe. An incremental local index avoids scanning the entire history on every reconnect.
- Upload offline additions directly when the Relay is unchanged. Resume from the last completed sequence when only the Relay changed. When both sides changed, compare group digests and exchange missing records.
- Disconnecting clears the device token and derived keys. The local identity index and checkpoint remain available for the same Relay, vault and key. Clearing history invalidates them.
- The first sync after upgrading builds the index and may take longer. Existing Relay v3 deployments and import codes need no changes.

## Verification

- Compared reconnects using 10,000 and 100,000 synthetic posts in Chromium.
- Tested offline imports, status-only edits, changes on both devices, interrupted uploads, concurrent indexing, credential changes and clearing history.
- Checked the action popup and settings in both color schemes and verified the single-request reconnect through the settings page.
