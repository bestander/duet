# Architecture and design decisions

How duet is built and why. For setup and daily use, see the [README](../README.md). For open work, see [FOLLOWUPS.md](FOLLOWUPS.md).

---

## Problem

Play one film on two wireless screens in the same room, visibly in sync. macOS can AirPlay-mirror to only one external display at a time, and every mirrored path adds hundreds of milliseconds of buffering that cannot be measured or removed from software on the Mac.

## Approach

**Do not mirror to the projector.** The Mars 3 runs Android TV with Kodi: it **pulls** the file over HTTP from the Mac and decodes locally. That leaves one mirrored path (Mac → portable monitor via AirPlay) on a separate protocol stack.

The projector is the **master** (free-running, plays audio). A muted local **mpv**, fullscreen on the AirPlay display, is the **slave** — steered by a PI loop on playback rate to match `master + offset`.

Two consequences:

1. **Audio from the projector only.** Two audio sources ~20 ms apart comb-filter; two video sources ~100 ms apart are barely noticeable.
2. **All fine correction on the Mac.** Kodi has no usable float rate control (`SetSpeed` is integer steps). The master must free-run.

---

## Alternatives considered

| Approach | Verdict |
|---|---|
| Chromecast default receiver on Mars 3 | **Rejected** — no Matroska; ~1 s position granularity |
| **Kodi HTTP pull + JSON-RPC** | **Shipped** — any codec; ms API (quantised ~205 ms in practice) |
| AirPlay-mirror to both screens | **Impossible** — one AirPlay slot |
| USB-C to portable monitor (DP alt mode) | **Best hardware fix** — removes AirPlay unknown entirely |
| DLNA / UPnP push | **Rejected** — 1 s position granularity |
| Plex Companion API | **Rejected** — undocumented, coarse |
| Custom GStreamer + `GstNetClientClock` | Correct for videowalls; overkill here |
| Syncplay | Desktop-only |

Push-based designs (AirPlay/DLNA from Mac, VLC `sout`) fail because they read the **send** clock, not the **display** clock, and seeks re-buffer the receiver for seconds.

**Escape hatch:** if HDMI (or an extender) can reach either screen, plug both in — one machine, one clock, no sync problem.

---

## Sync targets

| Context | Tolerance |
|---|---|
| Two videos in one field of view | ~50 ms invisible; ~100 ms reads wrong |
| Video vs projector audio (slave judged against master audio) | Video *ahead* ~125 ms OK; *behind* only ~45 ms — **bias slave early** |
| Loop steady-state target | **±40 ms** after calibration |

Drift from crystal mismatch is ~20–50 ppm (~20–50 ms per 17 min) — slow enough to correct invisibly by rate.

---

## Control loop

### Position estimation

Poll each player at **8 Hz**, RTT-compensate samples, fit a ~10 s sliding-window line for smoothed position and effective rate.

Kodi reports position quantised to **~205 ms** despite a milliseconds field. Faster polling averages that noise down (simulated: 10.5 ms error at 2 Hz → 4.1 ms at 8 Hz). Each JSON-RPC costs ~8 ms (~6% duty cycle at 8 Hz).

### PI correction

```
commanded_slave_rate = 1 + integral + clamp(-kp × error)
```

| Parameter | Value |
|---|---|
| `kp` | 0.10 |
| `ki` | 3×10⁻⁴ |
| `deadband` | 8 ms |
| P cap | ±3% |
| Seek threshold | 400 ms |

- **Integrator** — learns constant clock-rate difference; survives seeks.
- **Proportional** — startup, stall recovery, manual nudges; bounded.

Above seek threshold: hard seek, then 1.5 s hold while the estimator refills.

A discarded design estimated clock ratio from observed playback rates; it chased its own corrections and diverged.

### Measured loop performance

Mars 3 / Kodi 21.2 master, muted mpv slave, 5 GHz, 8 Hz, 150 s:

| Metric | Value |
|---|---|
| Mean \|error\| after convergence | **18.8 ms** |
| Within 25 ms | 93% |
| Within 40 ms | 100% |
| Converge time | ~25 s |

**These numbers are playback-clock alignment, not on-screen picture alignment.** See [Clock sync vs picture sync](#clock-sync-vs-picture-sync) below.

### Hardware findings

1. **`--video-sync=display-resample` disables mpv rate control** — commanded 1.008 and 0.992 both measured 1.0009. Default `audio` mode tracks within 0.1 ms/s.
2. **2.4 GHz is unusable** — 0.60–0.89× playback, 530 ms median RPC. 5 GHz: 0.9988×, 8 ms RPC.

### Stall mirroring

When the projector stalls, pausing the slave and resuming only after paying back accumulated lead beats letting mpv run ahead and seek back (visible jump on the second screen). Detection uses Kodi `cachepercentage` (predictive) and frozen position (reactive, limited by ~205 ms telemetry).

---

## Clock sync vs picture sync

```
slave:   mpv time-pos → compositor → AirPlay encode → wifi → receiver → panel
master:  Kodi position → ~205 ms staleness → decode → DLP panel

true on-screen offset = loop error + (slave display latency − master display latency)
```

The loop controls the first term (~19 ms). The second term is unknown without looking at both screens — hence per-receiver **offset** calibration.

---

## Optical calibration

Software cannot observe photons. Calibration plays source-specific **grayscale temporal codes** through the normal pipelines while a Mac camera watches both screens.

### Why coded luma

- **Distinct source codes** — the camera can separate projector spill from direct second-screen light instead of assuming each camera region contains only one source.
- **Characterized optical mixing** — each source varies alone first, producing a 2×2 matrix that is inverted during timing measurement.
- **Interior screen masks** — eroded regions avoid borders, wall spill, and reflections.
- **Luma not chroma** — survives AirPlay 4:2:0; avoids DLP vs LCD colour mismatch.
- **Limited projector stimulus** — projector video uses 20–60% luma; the screen uses 20–85%.
- **Code correlation** — recovers each source's camera arrival time independent of gain, then subtracts the two times.

### Measurement

1. Hold full-frame red/green cards to identify and frame both displays.
2. Vary the projector while the second screen is constant, then reverse them.
3. Reject saturated, noisy, tiny, overlapping, or ill-conditioned observations.
4. Play deterministic low-cross-correlation codes on both synchronized players.
5. Invert the optical mixing matrix and correlate each recovered source with its known code.
6. Apply `screen arrival − projector arrival` as the slave offset.
7. Repeat with an independent code section and reject residuals over 80 ms.

Failure diagnostics name the failed quantity: clipping percentage, screen signal-to-noise, matrix condition, code correlation, or projector-spill ratio.

### Shipped flow

1. Camera framing snapshot with red projector and green second-screen cards.
2. Label screens, erode their masks, and characterize cross-talk.
3. Sync loop runs during coded measurement.
4. Recover both optical sources, apply their relative delay, and check the residual.
5. Seek both players to a source-specific timer segment while retaining the offset.
6. Ask the user to start a phone recording with both displays visible.
7. Play six seconds of moving timer followed by a four-second encoded `FREEZE` hold.
8. Capture running, transition, and hold camera samples, then require the user to confirm from the phone video that both displays entered `FREEZE` in the same frame.

The freeze boundary is part of both source clips on the 24000/1001 frame grid.
Duet does not send pause commands at that boundary; Kodi JSON-RPC and mpv IPC
pause commands run only after capture, so their different delivery latencies
cannot affect the marker. The phone recording is an independent human check for
false correlation peaks or changed buffering. Matching final hold values alone
is not evidence of synchronization because both devices eventually reach that
frame. The check does not measure absolute display latency because camera
latency is unknown.

By-eye **sweeping bar** (`calibrate.ts`) remains as fallback (~one frame precision).

### Physical constraints

Screens **side by side, same height** (rolling shutter). Dim lights; projector eco/dynamic contrast off. Camera rigid.

---

## Code layout

```
src/
  app.ts              interactive menu and playback UI
  cli.ts              command-line entry
  playback.ts         start Kodi + mpv + session
  session.ts          sync loop, stall mirroring, drift log
  media-server.ts     range-capable HTTP file server (:8099)
  config.ts           ~/.config/duet/
  discover.ts         subnet scan + Bonjour
  kodi-discover.ts    JSON-RPC verify (port 8080 ≠ Kodi)
  players/
    types.ts          Player interface
    kodi.ts           master — JSON-RPC over HTTP
    mpv.ts            slave — unix-socket IPC
    fake.ts           simulated player (duet sim)
  sync/
    estimator.ts      sliding-window linear fit
    controller.ts     PI + seek ladder
  optical/            camera calibration pipeline
  calibrate.ts        by-eye sweeping-bar clip
  plex/               sign-in, cache, download
  nettest/            wifi + Kodi + HTTP + AirPlay checks
  transcode.ts        4K → 1080p sidecar
  prepare.ts          transcode prompt before play
  mirror.ts           AirPlay mpv scale height
```

### Player interface

```ts
interface Player {
  open(url, startAt): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(sec): Promise<void>
  setRate?(r): Promise<void>   // slave only
  getState(): Promise<{ pos, rate, playing, ready, ... }>
}
```

- **Kodi** — `Player.Open` with HTTP URL; position from `Player.GetProperties`.
- **mpv** — local file path (no HTTP round-trip); rate via IPC `speed` property.
- **Media server** — dumb static file + `Accept-Ranges: bytes`; Kodi pulls, mpv does not.

### Why mpv, not VLC

VLC HTTP reports coarse position and keyframe-approximate seeks. mpv reports displayed-frame PTS and seeks exactly — required for closing the loop.

---

## Testing without hardware

| Command | What it exercises |
|---|---|
| `duet selftest` | Two mpv windows — IPC, HTTP ranges, estimator, controller (shared machine clock) |
| `duet sim` | Fake players — skew, latency, jitter, stalls, quantised telemetry |
| `npm test` | Unit tests for mirror, nettest, plex, transcode |

---

## References

- [Nebula Mars 3 — Android TV, Chromecast](https://www.projectorcentral.com/anker-nebula-mars-3-led-projector-review.htm)
- [ASUS ZenScreen Go MB16AWP specs](https://www.asus.com/us/displays-desktops/monitors/zenscreen/asus-zenscreen-go-mb16awp/techspec)
- [Apple — extend or mirror displays](https://support.apple.com/guide/mac-help/extend-mirror-mac-desktop-multiple-displays-mchlb5f905a1/mac)
