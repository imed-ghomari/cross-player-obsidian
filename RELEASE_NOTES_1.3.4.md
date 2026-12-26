# Cross Player 1.3.4

This release makes the player, the download panel and the queue header behave as expected.

## Arrow keys seek exactly the time you set

- In long videos, pressing the left or right arrow used to jump much further than the **Seek Forward/Backward Seconds** setting. The browser's own video controls were also seeking on the same key press, using a step that grows with the file length.
- Cross Player now handles the arrow keys first, so the browser's built-in seek is skipped. Left and right now move by exactly the number of seconds in Settings, on every file length.
- This works on desktop, including when the native video controls have focus.

## Speed presets button no longer repeats the current speed

- The queue header used to show the speed twice: once in **Speed: 1.5x** and again on the preset dropdown next to it.
- The preset control is now a fixed **Presets** button. It always shows the list of presets, and the preset currently in use gets a checkmark. The current speed stays in the speed display only.
- Presets still come from Settings > Speed Presets. Leave the list empty to hide the button.

## Downloads show the media title, even on errors

- When a download failed early, the panel could show a video ID or the raw link instead of a readable name.
- Cross Player now asks yt-dlp for the title as soon as a download starts. The title is shown while the file downloads and also on error, so you can tell which media failed.
- If yt-dlp fails, Cross Player retries the download once automatically before showing an error. The Retry button still works as before.

## Total download progress is correct when the batch changes

- Adding another file while downloads were running left the total progress bar stuck at its old value.
- The total now counts every item in the batch, including the new one, so it reflects the real remaining work. Removing a finished download from the list no longer moves it backwards.

## Notes

- No settings were changed or reset.
