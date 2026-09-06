# sauna-vlc — synchronized dual-screen playback

Play one movie on two screens at once — a Nebula Mars 3 projector and an ASUS
ZenScreen Go MB16AWP — sourced from a MacBook Pro, kept in sync to within a few
tens of milliseconds.

---

## 1. The core insight

The stated blocker ("can't cast to two remote devices at once") is real but only
applies to **mirroring**. Mirroring means the Mac must encode and push a video
stream per device; macOS will do one AirPlay display at a time, and every
mirrored path adds several hundred ms of buffering you cannot measure or remove.

The fix is to **stop mirroring to the projector entirely**. The Mars 3 runs
Android TV 11 with Google Play and Chromecast built-in — it is a full computer
with a hardware video decoder and its own network stack. It should **pull** the
file over HTTP from the Mac and decode it itself. That leaves exactly one
mirrored path (Mac → ASUS), which is a different protocol stack (AirPlay) and so
coexists with the Cast session without contention.

So:

```
                    ┌──────────────────────────────────────┐
                    │  MacBook Pro                         │
   Plex / file ────▶│  ├─ HTTP media server (range reqs)   │
                    │  ├─ mpv, fullscreen  ────────────────┼── AirPlay ──▶ ASUS MB16AWP
                    │  └─ sync controller (Electron tray)  │              (the SLAVE)
                    └───────┬──────────────────────────────┘
                            │ HTTP pull (video bytes)
                            │ Cast / JSON-RPC (control + position)
                            ▼
                      Nebula Mars 3  ← the MASTER, free-running, plays audio
```

**Two more decisions that fall out of this and simplify everything:**

1. **Audio comes from the Mars 3 only.** The Mac copy is muted. Two audio
   sources at 20 ms offset comb-filter and sound instantly wrong; two *video*
   sources at 100 ms offset are barely noticeable. Muting the slave removes the
   hardest constraint and lets the slave be freely time-shifted.
2. **All fine correction happens on the Mac**, never on the projector. mpv has
   arbitrary float `speed` and frame-exact seeking; Cast and Kodi do not (Kodi's
   `Player.SetSpeed` only takes integers, `SetTempo` only 0.1 steps). Master =
   projector = free-running and untouched after start. This is exactly the
   master/slave split you asked for, and it means the projector-side player
   choice barely matters — it only needs load / play / pause / seek / report.

---

## 2. Alternatives considered

| # | Approach | Sync ceiling | Effort | Verdict |
|---|----------|--------------|--------|---------|
| A | **Cast-pull to Mars 3 + local mpv on AirPlay'd ASUS** | ~50–150 ms | Medium | **Recommended.** No install on the projector. |
| B | Sideload Kodi/VLC on Mars 3 (HTTP pull, JSON-RPC) + local mpv | ~30–80 ms | Medium+ | **Fallback / likely endgame** — better telemetry and plays any codec. Same controller, swap one adapter. |
| C | Wire the ASUS over USB-C (DP alt mode) | Same, minus all jitter | Low | **Do this if a cable can reach.** Kills the weakest link outright. |
| D | AirPlay-mirror to both devices | — | — | Doesn't work. This is the problem you hit. |
| E | Custom GStreamer apps with `GstNetClientClock` | <10 ms, frame-accurate | High | The industrially correct answer (this is how videowalls work). Requires writing an Android app. Overkill. |
| F | Plex Companion API to drive Plex clients on both | ~200 ms–1 s | Medium | Undocumented, flaky, coarse timelines. No. |
| G | DLNA/UPnP push to the projector | ~1 s | Low | `GetPositionInfo` is 1-second granularity. Too coarse to close a loop on. |
| H | Syncplay | — | — | Desktop-only, no Android TV. |

**The honest escape hatch:** if an HDMI cable (or a ~$40 HDMI-over-Cat6
extender) can physically reach the projector, plug both screens in and this
entire project evaporates — one machine, one clock, zero sync problem. Worth
five minutes of thought before writing any code. Everything below assumes the
answer is no.


### Notes on the push-based alternatives

A push design (AirPlay or DLNA from the Mac via Elmedia/QuickTime, or VLC's
`Media -> Stream` sout broadcast) is a better answer to "watch a Mac movie on the
projector" and a worse one to "sync two screens", for three reasons:

1. **It reads the wrong clock.** The Mac's position is where it has *sent up
   to*, upstream of a receiver-side buffer of 1-2s that varies and re-buffers.
   Closed-loop control needs measured output, not commanded input. Kodi reports
   the renderer's own decode clock, which is the only ground truth available.
2. **AirPlay to the projector re-creates the original blocker.** Nebula Cast
   makes the Mars 3 an AirPlay receiver; the ASUS already is one. The single
   AirPlay slot must be spent on the ASUS, which has no player in it and so
   *must* be mirrored.
3. **A `sout` broadcast is not seekable.** The receiver gets a one-way pipe, so
   every correction becomes a source-side seek that re-buffers the projector for
   seconds. (Note this is a different VLC feature from its HTTP control
   interface; the two are unrelated.)

Worth adopting from that direction regardless:

- **Wire the Mac to Ethernet.** It is currently uploading the movie *and* the
  AirPlay mirror over one radio. Moving the file serving to Ethernet removes
  that contention. Best reliability-per-effort item here, and it is a cable to
  the Mac, not to either screen.
- **ADB over network** to launch a URL by intent, as a Kodi-free fallback:
  `adb shell am start -a android.intent.action.VIEW -d "http://mac:8099/media" -t "video/*"`.
  Launch only -- no position feedback -- so it is a fallback, not a substitute.
- VLC for Android as the backup projector-side player.
- Test with a short file first.

---

## 3. What "in sync" actually means here

- Two videos in the same field of view: offsets above ~100 ms read as wrong on
  cuts and motion; ~50 ms is invisible.
- Because audio comes from the Mars 3, the ASUS image is judged against that
  audio. Human tolerance is asymmetric: video *ahead* of audio is fine to
  ~125 ms, video *behind* audio only to ~45 ms. **So bias the slave early, not
  late.** If the two screens are in different rooms, tolerance is seconds and
  none of this matters much.
- **Realistic target: ±40 ms steady-state, after a one-time calibration.** The
  floor is set by AirPlay jitter to the ASUS, which is the one term the software
  cannot fix.

**Why drift happens at all:** each device renders to its own crystal. 20–50 ppm
offset ≈ 20–50 ms of drift per 17 minutes. That's slow — a correction every
60–120 s is plenty, and it can be done invisibly by rate rather than by seeking.

---

## 4. The sync algorithm

**Position estimation (per player).** Poll at ~2 Hz, timestamping send and
receive:

```
t0 = mono(); reply = poll(); t1 = mono()
sample = { wall: (t0+t1)/2, pos: reply.position }
```

Keep a sliding window of ~10 s of samples and fit a line. The slope is that
player's *effective rate*, the intercept gives a smoothed position. This matters
because Chromecast only refreshes `currentTime` about once a second and quantizes
it — single samples are far too noisy to close a loop on, but a regression over
20 of them is smooth and gives you the drift rate for free.

**Two-term correction (PI).** Split deliberately, because the terms do different jobs:

- **I -- the integrator** learns the constant clock-rate difference between the
  two devices and cancels the *cause* of drift. It is what removes steady-state
  error; a P-only loop parks at a permanent offset proportional to the drift.
- **P -- the proportional term** handles everything else: startup convergence,
  recovery from a stall, a manually nudged offset. It is bounded and decays as
  the error closes, so corrections stay invisible.

Commanded slave rate = `1 + integral + clamp(-kp * error)`, with the P term
silenced inside a small deadband. Measured gains: `kp=0.10`, `ki=3e-4`,
`deadband=8ms`, P capped at +/-3%.

A discarded earlier design estimated the clock ratio directly from the two
observed playback rates. It does not work, and the simulator caught it: the
slave's observed rate already includes the corrections applied to it, so the
estimate chases its own tail. It ran away to -12000ppm against a true -40ppm and
sat at 54ms steady-state error. An integrator over the *error* has no such
feedback path.

Above `seekThreshold` (400ms) the loop seeks instead of steering, then holds
corrections for 1.5s while the seek lands and the estimator window refills. The
integrator survives a seek -- it describes the hardware, which seeking does not
change.

**Measured in simulation** (`sauna sim`, 40ppm clock skew, 90s, steady state):

| master telemetry | mean \|err\| | max \|err\| |
|---|---|---|
| 30ms latency, 1ms resolution | 2.7 ms | 5.5 ms |
| 80ms latency, 60ms jitter (wifi-ish Kodi) | 4.8 ms | 8.6 ms |
| 100ms position resolution | 10.9 ms | 23.8 ms |
| 1s position resolution (Chromecast / DLNA) | 97.9 ms | 264.7 ms |

The last row is why the projector-side player must report milliseconds. It rules
out both the Chromecast default receiver and DLNA's `GetPositionInfo` on
accuracy grounds alone, independent of the Matroska problem.

**Measured on the real hardware** (Mars 3 running Kodi 21.2 as master, muted
local mpv as slave, 5GHz, 8Hz polling, 150s run):

| | |
|---|---|
| mean \|error\| after convergence | **18.8 ms** |
| within 25 ms | **93%** of samples |
| within 40 ms | **100%** of samples |
| time to converge | ~25 s |

Two hardware findings that the simulator could not have produced:

1. **`--video-sync=display-resample` silently disables rate control.** It slaves
   playback to the display's refresh clock: commanded 1.008 and commanded 0.992
   both measured 1.0009 actual. The correction mechanism the whole design rests
   on did nothing. mpv's default `audio` mode tracks commanded speed to within
   0.1 ms/s. Measure the actual rate by regression, not by differencing two
   positions -- mpv reports the displayed frame's PTS, quantised to 41.7 ms at
   23.976fps, which swamps a short two-point measurement.
2. **The 2.4GHz band cannot carry this at all.** On 802.11n/20MHz/channel 1
   (14 Mbps tx rate) the projector played at 0.60-0.89x real time with 530 ms
   median RPC latency. On 802.11ac/80MHz/5GHz (234 Mbps) the same code gave
   0.9988x and 8 ms. 5GHz is a hard requirement, not a nicety.

**These numbers describe the control loop, not the picture.** The simulator's
slave is a perfect mpv; it does not model the AirPlay mirror to the ASUS, which
sits *downstream* of mpv and is therefore invisible to the loop. That jitter is
the irreducible term, and Phase 0 spike 5 is what measures it.

**Startup.** Don't try to be clever about simultaneous PLAY. Load both paused,
wait for both to report ready, fire PLAY at both, then let the loop converge
over 2–3 seconds. Optionally hold the slave black for the first 2 s so the
convergence isn't visible.

---

## 5. Calibration

The AirPlay path has a large, roughly constant latency (a few hundred ms) that
software cannot measure from the inside. Handle it as a stored per-device
constant:

1. Generate a test clip with ffmpeg: big frame counter plus a full-screen white
   flash every second.
2. Play it through the normal pipeline. The user looks at both screens and taps
   ←/→ to nudge `offset_ms` until the flashes coincide.
3. Save the offset. Done in 30 seconds, once.

Stretch: auto-calibrate by filming both screens at 240 fps on a phone and
counting frames — useful during the spike phase to characterize AirPlay jitter,
not needed in the product.

---

## 6. Architecture

```
src/main/
  index.ts            electron main, tray, power-save blocker
  media-server.ts     range-capable static HTTP server for the chosen file
  plex.ts             optional: browse library, resolve direct-play URL + token
  players/
    types.ts          Player: load/play/pause/seek/setRate/getState
    cast.ts           Chromecast via castv2 (Mars 3)          [A]
    kodi.ts           Kodi JSON-RPC over WebSocket (Mars 3)    [B]
    mpv.ts            local mpv over unix-socket JSON IPC      [slave]
    vlc-http.ts       optional VLC desktop adapter
    fake.ts           simulated player: configurable skew, latency, jitter
  sync/
    clock.ts          monotonic time, RTT compensation
    estimator.ts      sliding-window linear fit -> {pos(t), rate}
    controller.ts     deadband / rate / seek ladder
  session.ts          state machine: idle→loading→buffering→syncing→playing⇄paused
src/renderer/         small UI: transport, live drift graph, offset slider
```

**Player interface** — the whole design rests on this being narrow:

```ts
interface Player {
  load(url: string, startAt: number): Promise<void>
  play(): Promise<void>; pause(): Promise<void>
  seek(t: number): Promise<void>
  setRate?(r: number): Promise<void>        // slave only
  getState(): Promise<{ pos: number; rate: number; playing: boolean }>
}
```

**mpv invocation** (the slave):

```
mpv --input-ipc-server=/tmp/sauna.sock --fullscreen --screen=1 \
    --no-audio --keep-open=yes --hwdec=videotoolbox \
    --video-sync=display-resample --osc=no
```

`--screen=1` targets the AirPlay'd display. Control is newline-delimited JSON:
`{"command":["set_property","speed",1.02]}`, `{"command":["seek",T,"absolute+exact"]}`.

**Why mpv and not VLC**, despite the repo name: VLC's HTTP interface reports
`<time>` in whole seconds, its `<position>` float is coarse, and its seeks are
keyframe-approximate — potentially seconds off with long GOPs. mpv reports the
displayed frame's PTS and seeks exactly. Same FFmpeg underneath. A VLC adapter
can exist as an option, but it should not be the one closing the control loop.

**Media serving.** v1: the app's own range-capable HTTP server over the selected
file. mpv opens the local path directly (no network hop); only the projector
streams. Plex integration later resolves a direct-play URL
(`/library/parts/<id>/<epoch>/file.ext?X-Plex-Token=…`) so you can browse the
library instead of picking files.

**Testing without hardware.** `fake.ts` plus recorded telemetry replay lets you
develop and unit-test ~80% of the controller offline. Build this early.

---

## 7. Phase 0 — spikes (do these before writing the app)

Every one of these can invalidate a design choice. Half a day, total.

1. **Is the Mars 3 discoverable as a Cast receiver?**
   `dns-sd -B _googlecast._tcp` — should list it.
2. **Will the Default Media Receiver play your actual media?** This is the
   biggest risk in route A: it wants H.264 in mp4, and is unreliable with HEVC,
   AC3/DTS audio, and MKV subtitle tracks — which is a lot of Plex libraries.
   Test with a real movie file, not a sample. *Failure here → route B.*
3. **Can you install Kodi (or VLC) on the Mars 3 from Play Store**, enable
   "Allow remote control via HTTP", and `curl` a `Player.GetProperties` call?
   Confirms the fallback exists.
4. **Does the ASUS appear as an AirPlay target, and does macOS offer "Extend
   Display"** (Control Center → Screen Mirroring → the device → Change)? Apple
   sometimes offers extend only for Apple TV / Mac receivers. *If extend is
   unavailable:* mirror the MacBook's own display instead and run mpv fullscreen
   on it — the Mac shows the movie too, which is harmless.
5. **Characterize AirPlay latency and jitter to the ASUS.** Play the flash
   counter, film both screens at 240 fps, count frames. This number decides
   whether ±40 ms is achievable or whether you should cable it.
6. **Bandwidth.** One direct-play stream to the projector plus AirPlay mirroring,
   both on 5 GHz — watch for stutter over 20 minutes.
7. **Plex direct-play URL** with token: does it play in mpv and cast cleanly?

---

## 8. Milestones

- **M0 — Spikes.** As above. Write down the AirPlay offset; it becomes the
  default calibration constant.
- **M1 — CLI (`sauna play <file>`).** Media server + cast adapter + mpv adapter +
  sync loop + CSV drift log. *This is the entire product minus the UI.* Ship and
  watch a whole movie on it before touching Electron.
- **M2 — Electron tray.** Transport controls, device pickers, live drift graph,
  offset slider with ←/→ nudging, persisted per-device offsets.
- **M3 — Plex browsing** and the calibration flow.
- **M4 — Robustness.** Reconnect on drop, buffering detection, EOF, resume
  points, `powerSaveBlocker` so the Mac never sleeps mid-film.

Kill criteria worth agreeing up front: if after M0 the AirPlay jitter to the
ASUS exceeds ±100 ms, cable the ASUS (option C) rather than trying to out-engineer
it in software.

---

## 9. Sources for the hardware claims

- [Anker Nebula Mars 3 review — Android TV 11, Chromecast built-in](https://www.projectorcentral.com/anker-nebula-mars-3-led-projector-review.htm)
- [Nebula: how to use Nebula Cast and Chromecast](https://service.soundcore.com/article-description/Nebula-Mars-3-Projector-How-to-Use-Nebula-Cast-and-Chromecast-Guide-Tutorial)
- [ASUS ZenScreen Go MB16AWP — official specs (Miracast + AirPlay, USB-C)](https://www.asus.com/us/displays-desktops/monitors/zenscreen/asus-zenscreen-go-mb16awp/techspec)
- [ASUS: how to mirror wirelessly to MB16AWP](https://www.asus.com/support/faq/1047708/)
- [Apple: extend or mirror your Mac desktop across multiple displays](https://support.apple.com/guide/mac-help/extend-mirror-mac-desktop-multiple-displays-mchlb5f905a1/mac)
