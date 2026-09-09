# Latency Submenu and Playback Drift Check Design

## Goal

Group the existing sync and network diagnostics under one `Test latency` menu,
and add a standalone visual check that plays concurrent timers on both displays
with the saved offset and active drift correction. The check must not
recalibrate or change the stored offset.

## Non-goals

- Measuring absolute photon latency.
- Encoding a `FREEZE` hold or requiring a phone recording.
- Recalibrating or offering offset save/accept from this check.
- Changing the Mac-camera or by-eye calibration algorithms.
- Changing the network-test measurements themselves.

## Menu

The main menu replaces the separate `Sync playback devices` and `Test network`
entries with a single item:

- **Test latency** — hint lists the current saved offset when one exists.

`Test latency` opens:

- **Sync playback devices** — existing camera / by-eye calibration.
- **Verify playback drift** — new standalone timer check.
- **Test network** — existing Wi-Fi, Kodi, HTTP, and AirPlay diagnostics.
- **Back**

Camera and by-eye calibration keep their current prompts and save behavior.
Network test keep its current report. Only the navigation path changes.

## Drift-check clips

Generate two cached 60-second clips, once:

- `optical-timer-projector-v1.mkv`
- `optical-timer-screen-v1.mkv`

Each frame is the existing running-timer bitmap (`PROJECTOR` or `AIRPLAY`,
timestamp, `FRAME` number). There is no `FREEZE` label and no freeze hold.
Timestamps and frame numbers are derived from the encoded 24000/1001 frame
grid, starting at frame 0 / 00:00.000.

Clip generation failure aborts the check without changing the saved offset.

## Playback behavior

`Verify playback drift` uses the same device gate as sync: projector host plus
an extended AirPlay display. Missing devices abort with the existing device-gate
prompts.

Playback then:

1. Starts both players on the role-specific timer clips.
2. Applies the saved offset for the current display name. If none is stored,
   the offset is 0 and the terminal states that the display is not calibrated.
3. Starts the normal session controller used during movie playback. Rate and
   seek corrections remain active.
4. Shows the existing dual-screen transport UI (pause, seek, offset nudge,
   resync, quit). Enter does not save an offset. Quitting never writes config.

Near the end of each 60-second clip, duet pauses both players, seeks both
clips to zero while retaining the current offset, and resumes. The rewind is
coordinated; the terminal states that this reset is not a drift event.

The loop continues until the user quits.

## How to judge the check

Matching timestamps and frame numbers on both displays mean the current
offset plus active correction are keeping the pictures together. Growing
disagreement over a 60-second pass means residual drift is visible. The
brief rewind at the boundary is expected and must not be treated as evidence.

## Error handling

- Missing projector or second screen: existing device-gate recovery; no
  playback starts.
- Clip generation failure: abort; previous offset unchanged.
- Playback or IPC failure: clean up both players and return to the submenu;
  previous offset unchanged.
- User quit: clean up both players; previous offset unchanged.

## Testing

Unit tests verify:

- timer clip paths use the `v1` names above;
- each clip is 60 seconds of running timer and never renders `FREEZE`;
- consecutive frames increment timestamp and frame number on the encoded grid;
- projector and AirPlay frames differ only in role styling;
- rewind targeting uses clip start 0 while retaining the session offset;
- the drift check does not call config save;
- main-menu and submenu labels match this design.

A hardware smoke test starts `Verify playback drift`, confirms both displays
show running timers, confirms the coordinated rewind, quits, and verifies the
saved offset is unchanged.
