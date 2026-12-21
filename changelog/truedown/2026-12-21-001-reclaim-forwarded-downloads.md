# Add pending LAN downloads to this device

- When forwarding is turned off, offer to add pending downloads to the local task list. Choosing to keep them pending leaves the action available in Settings.
- Let any in-flight send settle before moving it. Downloads with a confirmed remote receipt stay assigned to the receiving device.
- Process existing local downloads first and preserve each moved task's pause setting. Confirmed moves resume after restart if the local inbox was unavailable.

## Verification

- Go tests cover in-flight receipts, local queue priority, paused tasks, and recovery after restart.
- The Windows desktop test verifies that only the Settings window can request a move to the local queue.
