# Optical Freeze Validation Design

## Goal

Make the final optical-calibration check easy to verify with a phone recording.
Both display timers must visibly enter a frozen state on the same source frame
at the same real-world moment. Network pause timing must not determine the
result.

## Non-goals

- Measuring either display's absolute photon latency.
- Synchronizing a phone camera clock with duet.
- Automatically interpreting the phone recording.
- Treating matching final frozen values as proof of synchronization.

## Why playback pause is unsuitable

Kodi receives pause through JSON-RPC while mpv receives a local IPC command.
Those commands have different and variable delivery, processing, and display
latencies. Sending them concurrently cannot produce a deterministic optical
freeze.

Instead, the freeze is encoded into both validation clips. Each clip reaches a
shared source-frame boundary, renders one final timer frame, and repeats that
frame for the rest of the validation segment. The normal calibrated playback
offset causes those source boundaries to become visible simultaneously when
the calibration is correct.

## Validation segment

The existing ten-second validation segment is divided into:

1. **Running timer:** six seconds of the existing role-labelled timestamp and
   source-frame counter.
2. **Freeze hold:** four seconds repeating the final running-timer frame.

The hold frame displays:

- the existing `PROJECTOR` or `AIRPLAY` role label;
- a prominent `FREEZE` label;
- one shared source timestamp;
- one shared source frame number.

The two clips use identical timestamp and frame-number text on the hold frame.
Only the role styling differs.

The boundary is derived from the encoded 24000/1001 frame grid. Both the timer
immediately before the boundary and the repeated hold frame therefore describe
real encoded source frames rather than rounded wall-clock values.

## Playback behavior

Duet seeks both players to the validation segment while retaining the candidate
optical offset, then starts playback as it does today. It does not issue pause
commands at the freeze boundary.

Camera capture spans the running-to-frozen transition and continues into the
hold. Playback cleanup may pause both players only after capture has completed
and the encoded hold is already visible. Different pause-command arrival times
therefore cannot change the displayed timestamp or frame number.

## Camera preview

The generated contact sheet contains:

1. a late running-timer sample;
2. a sample near the freeze transition;
3. a sample within the stable freeze hold.

The contact sheet remains a convenient sanity check, but it is not presented as
proof that the visible transition occurred simultaneously. A static final frame
will eventually match even when the candidate offset is wrong.

## Phone-recording instructions

Before validation playback begins, duet instructs the user to:

1. Frame both displays in one phone-camera recording.
2. Use 60 fps or slow-motion recording when available.
3. Record until both displays show `FREEZE`.
4. Scrub the phone recording frame by frame.
5. Confirm that both displays change into `FREEZE` in the same phone frame and
   show the same source frame number.

The save choices become:

- **Freeze transition matches within one phone frame — save**
- **Freeze transition does not match — do not save**
- **Save anyway**

The prompt explicitly says to ignore differing values left by device pause
commands and not to approve merely because both displays eventually show the
same frozen value.

## Error handling

- Failure to generate the updated clips aborts validation without changing the
  saved offset.
- Camera/contact-sheet failure retains the existing retry, override, and cancel
  choices.
- Rejecting the phone check leaves the previously saved offset unchanged.
- The override remains explicit and is labelled as bypassing the phone check.

## Cache invalidation

The projector and screen optical clip filenames are bumped from `v7` to `v8`.
This prevents an existing moving-timer-only clip from bypassing the encoded
freeze behavior.

## Testing

Unit tests verify:

- the validation timeline has six running seconds and four hold seconds;
- the first hold frame is on the encoded frame grid;
- every hold-frame request renders the same timestamp and frame number;
- projector and AirPlay hold frames differ only in role styling;
- generated clip paths use `v8`;
- timer contact-sheet selection covers running, transition, and hold portions;
- validation rejection still preserves the previous offset;
- user-facing CLI and application choices use freeze-transition terminology.

A hardware smoke test records both displays with a phone, confirms the encoded
freeze transition can be inspected frame by frame, rejects the test
calibration, and verifies that the previous saved offset is unchanged.
