# Media previews, download speed charts and retry cleanup

- Stream audio and video in bounded blocks, including videos larger than 64 MiB. Improve image decoding, audio recognition and cleanup when switching or closing previews.
- Show live speed, a one-minute curve and a dashed speed limit in the sidebar and task details.
- Put queue and default download settings first. Group options in cards with a live concurrency indicator, consistent dropdown icons and motion that respects reduced-motion preferences.
- Clear owned partial HTTP files and their aria2 control files when cancelling a retry, including after a second failure. Preserve completed downloads and uncertain files.

## Verification

- Exercised Windows WebView2 media playback and navigation, browser preview cleanup, settings layouts and both chart views.
- Tested cancellation with a real stable aria2 process during a resumed transfer and after a repeat failure.
