# KDownloader popup startup

- Show the toolbar popup before initializing its controls. Enable search, creator fetching and history actions as soon as initialization finishes.
- Show a localized error if the controls fail to initialize.

## Verification

- Checked the native toolbar popup and the standalone popup page in Chrome 159 on Windows.
- With a synthetic 2.5-second delay in a shared script, the popup appeared in about 0.3 seconds after the change, compared with about 2.8 seconds before it.
