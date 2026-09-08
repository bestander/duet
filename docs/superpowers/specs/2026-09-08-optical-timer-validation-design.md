# Optical Timer Validation

## Goal

Give the user an independent, human-readable check after automatic camera calibration so a plausible but incorrect offset is not silently saved.

The check validates relative screen timing to one video frame. It does not claim to measure either display's absolute latency because the camera itself has an unknown delay.

## Validation Signal

Append an identical 10-second validation segment to both source-specific optical clips. Each video frame contains:

- a large `MM:SS.mmm` media timestamp;
- a large absolute frame number;
- a persistent `PROJECTOR` or `AIRPLAY` label;
- a dark, high-contrast background that does not resemble the coded calibration signal.

The timestamp and frame number are burned into video frames. They must not use Kodi or mpv OSD because independent control-command timing would create false mismatches.

At 24000/1001 fps, the validation resolution is one frame, approximately 41.7 ms. The millisecond display reflects the frame presentation timestamp and therefore advances in frame-sized increments.

## Flow

1. Complete coded measurement and compute the AirPlay offset.
2. Apply the offset and complete the automated residual check.
3. Seek both players to the validation segment while retaining the applied offset.
4. Play the timer for a short warmup.
5. Capture three camera images at separated moments and combine them into one contact sheet.
6. Open the contact sheet and show the calculated offset and automated residual.
7. Ask the user to choose:
   - **Timers match within one frame — save**
   - **Calibration looks wrong — do not save**
   - **Save anyway**

Normal confirmation saves the offset. Rejection returns to the calibration result screen without changing the stored offset. “Save anyway” is explicit and available for camera rolling-shutter or image-readability edge cases.

## Interpretation

The session intentionally keeps mpv's media position ahead by the calibrated offset. If that offset correctly compensates for AirPlay's additional physical latency, both screens emit the same timer frame at the camera at the same moment.

A mismatch in the contact sheet means the final displayed pictures disagree even if coded correlation reported a strong result. It may indicate a false peak, changed AirPlay buffering, camera movement, or a display-processing change.

One-frame disagreement is accepted because:

- the timer itself changes only once per video frame;
- the camera uses rolling shutter;
- projector and screen scanout may cross a frame boundary at different rows.

## Clip Generation

Extend the existing bitmap renderer with digits and punctuation needed for timestamps and frame numbers. Add a pure frame renderer that returns an RGB buffer for a requested role, timestamp, and frame number.

Encode one validation segment per role and append it to the corresponding optical clip. The role label differs, but timestamp and frame number content must be identical at each PTS. Both finished clips must retain equal duration.

The generated clip version changes so stale v5 clips are never reused.

## Camera Contact Sheet

Add a camera burst capture that records three JPEG frames in one ffmpeg process after the timer begins. This avoids three separate AVFoundation startup delays.

Combine the frames into one horizontal contact sheet with clear sample labels. Reuse existing camera permission handling, hard timeout behavior, and configuration-directory storage. The contact sheet is a visual artifact only; no OCR or automatic timer interpretation is required.

## Components

- `src/optical/bitmap.ts`: numeric glyphs and timer-frame rendering.
- `src/optical/clip.ts`: validation timeline, shared segment encoding, and clip version bump.
- `src/optical/camera.ts`: three-frame camera burst/contact-sheet capture.
- `src/optical/run.ts`: play validation timer and return its preview path.
- `src/app.ts`: interactive save/reject/override choice.
- `src/cli.ts`: terminal equivalent of the same choice.

## Errors

- If timer-segment generation fails, calibration stops before playback with the existing ffmpeg error format.
- If contact-sheet capture fails, do not save automatically. Offer retry, save anyway, or cancel.
- If the user rejects the timer comparison, leave the previously stored offset unchanged.
- Cleanup still stops both players and the media server for every outcome.

## Tests

- Bitmap tests verify all timer glyphs render and frames differ at adjacent frame numbers.
- Clip tests verify the validation segment is present, clip paths are versioned, role labels differ, timing content matches, and final durations remain equal.
- Camera tests verify burst arguments, output count validation, and contact-sheet path behavior without opening hardware.
- Flow tests verify save, reject, and override outcomes preserve or update configuration correctly through a pure decision helper.
- Full typecheck, unit tests, clip generation, equal-duration ffprobe checks, and a hardware smoke test complete verification.

## Scope

This adds human validation after automatic calibration. It does not add OCR, infer absolute per-screen latency, replace coded calibration, or display the timer during signal capture.
