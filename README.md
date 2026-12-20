# duet

**One movie, two wireless screens, kept in sync.**

Duet plays a single film on a projector and a portable monitor at the same time. A MacBook orchestrates both paths: the projector pulls the file over Wi‑Fi and decodes locally; the second screen is fed by AirPlay from a muted `mpv` window that tracks the projector's clock.

No cables to either screen. Audio comes from the projector only.

Further reading: [Architecture & decisions](docs/ARCHITECTURE.md) · [Follow-ups](docs/FOLLOWUPS.md)

---

## Hardware

This project was built and tested with:

| Role | Device | How it connects |
|---|---|---|
| **Orchestrator** | MacBook Pro | Serves the file and runs the sync loop |
| **Master display** | [Nebula Mars 3](https://www.seenebula.com/products/mars-3) Android projector | Wi‑Fi — pulls video over HTTP, controlled via Kodi JSON-RPC |
| **Slave display** | [ASUS ZenScreen Go MB16AWP](https://www.asus.com/displays-desktops/monitors/zenscreen/) portable monitor | AirPlay from the Mac (Screen Mirroring) |

The stack is not locked to these exact models — any Android projector running Kodi with HTTP remote control works as master; any AirPlay receiver works as slave. Display names (e.g. `MB16AWP`) are how per-receiver calibration offsets are stored.

**Network:** 5 GHz Wi‑Fi is effectively required. On 2.4 GHz the projector cannot sustain real-time playback and JSON-RPC latency explodes.

---

## How it works

The Mac has two jobs on two independent channels:

```
                    ┌──────────────────────────────────────┐
   Plex / file ────▶│  Mac                                 │
                    │  ├─ HTTP media server (:8099)        │
                    │  ├─ mpv (muted) ── AirPlay ────────┼──▶ Second screen (slave)
                    │  └─ sync controller                  │
                    └───────┬──────────────────────────────┘
                            │ HTTP pull (video bytes)
                            │ JSON-RPC (:8080, control + position)
                            ▼
                      Projector / Kodi (master, plays audio)
```

| Channel | Protocol | Carries |
|---|---|---|
| **Bytes** | Plain HTTP on `:8099`, byte-range requests | The movie file, *pulled* on demand by Kodi |
| **Control** | Kodi JSON-RPC on the projector (`:8080`) | Open, play, pause, seek, position readback |

Kodi on the projector is the **master**: it free-runs and is never rate-corrected. A local **mpv** instance, fullscreen on the AirPlay display, is the **slave** — steered by a PI loop on playback rate to match `master + offset`.

Audio is muted on the Mac. Two audio sources ~20 ms apart comb-filter and sound broken; two video sources ~100 ms apart are barely noticeable.

---

## Install

```bash
brew install mpv ffmpeg
git clone git@github.com:bestander/duet.git && cd duet
npm install
```

Run the interactive menu:

```bash
npm run duet
# or, after npm link / global install:
duet
```

Config and cached data live in `~/.config/duet/`. If you used the previous project name, an existing `~/.config/sauna-vlc/config.json` is read automatically and migrated on the next save.

---

## Projector setup (Kodi on Mars 3)

1. Install **Kodi** from the Play Store on the projector.
2. Open Kodi and leave it **in the foreground** — the HTTP API only runs while Kodi is visible.
3. **Settings → System** — click the settings level (bottom-left) until it reads **Advanced**.
4. **Settings → Services → Control** — enable:
   - *Allow remote control via HTTP* (port 8080; set username `kodi` and a password — Kodi 19+ effectively requires one)
   - *Allow remote control from applications on this system*
   - *Allow remote control from applications on other systems*

Find the projector on your LAN:

```bash
npm run duet -- discover
npm run duet -- probe --kodi 192.168.1.74
```

`discover` sweeps the subnet and cross-checks Bonjour names. `probe` confirms Kodi answers JSON-RPC and reports its version. The saved address in config is verified on each run — a stale IP from another network is dropped automatically.

### Optional: debloat the projector

Bloat apps were removed over ADB **for the main user only** (`pm uninstall --user 0`), and the home screen was switched from Google TV to [Projectivy Launcher](https://play.google.com/store/apps/details?id=com.spocky.projengmenu). Nothing was deleted from the system image, so everything can be restored. Requires *Developer options → USB/network debugging* on the projector and `brew install android-platform-tools`.

```bash
adb connect <projector-ip>:5555
```

Removed packages:

```
com.sling com.google.android.videos com.google.android.youtube.tvmusic
com.google.android.play.games com.cltv.fast fusion.android.tv.demo
com.google.android.tvrecommendations com.google.android.feedback
com.android.tv.feedbackconsent com.zhixin.logservice.nebula
com.alphainventor.filemanager nextapp.fx com.nebula.fileexplorerpro
com.internet.tvbrowser
```

**Restore the Google TV home screen:**

```bash
adb shell pm enable com.google.android.tvlauncher
adb shell cmd package set-home-activity com.google.android.tvlauncher/.MainActivity
```

Optionally uninstall Projectivy afterwards: `adb shell pm uninstall com.spocky.projengmenu`.

**Restore a removed app** (any package from the list above):

```bash
adb shell cmd package install-existing <package>
```

A factory reset (Settings → Device Preferences → Reset) restores everything at once.

---

## Second screen setup (AirPlay)

**Duet cannot start AirPlay** — macOS exposes no API for Screen Mirroring. Start it manually before playback:

1. **Control Center → Screen Mirroring** → select the ZenScreen (or your receiver).
2. Choose **Extended display** if offered — then pass `--screen 1` (or whatever `duet displays` shows).
3. If macOS only offers **Mirror built-in**, leave `--screen` at `0`.

```bash
npm run duet -- displays
```

---

## Interactive menu

```bash
npm run duet
```

| Menu item | What it does |
|---|---|
| **Play movie** | Arrow-key file browser; plays with the saved per-receiver offset. Large 4K files can be re-encoded to a 1080p sidecar first. |
| **Download from Plex** | Sign in, search a cached library, download locally, then play through the normal pipeline. |
| **Test latency** | Submenu: sync playback devices, verify playback drift, and test the network. |
| **Sync playback devices** | Find projector + second screen, then calibrate the on-screen offset (Mac camera or by-eye sweeping bar). |
| **Verify playback drift** | Play looping 60-second timers on both screens with the saved offset and live correction. Does not save. |
| **Test network** | 5 GHz check, Kodi latency, HTTP throughput, AirPlay health, and both streams under contention. |

While you browse for a file, duet locates devices in the background. If the projector or second screen is missing when you press play, you get a checklist instead of an opaque failure.

### During playback

```
  film.mkv
  MB16AWP  ·  offset +120ms
  space pause · ← → seek 30s (hold to accelerate) · r resync · q quit

  play    [.........o..........]   +3ms   offset +120ms   rate 1.0004
  master  ping 8ms   buffer 100%   11.4 Mbps   stalls 0
  slave   ping 1ms   rate

  [━━━━━━━━━ 15:35 ────────────────────────────────────── 1:29:58]
```

| Key | Action |
|---|---|
| `space` | Pause / resume both |
| `←` `→` | Seek ±30 s (accelerates while held) |
| `↑` `↓` | Nudge offset ±50 ms (compensates AirPlay delay) |
| `,` `.` | Nudge offset ±10 ms |
| `r` | Hard resync |
| `q` | Quit (saves offset changes) |

**Up** makes the second screen's picture arrive sooner — the slave target is `master + offset`, so a larger offset drives it further ahead in the film.

Ctrl-C stops the projector, kills mpv, closes the media server, and restores the terminal. A second Ctrl-C exits immediately if cleanup hangs.

---

## Calibration

The sync loop aligns **playback clocks** (~19 ms); the two **pictures** can still disagree because AirPlay and the projector have different display latency. Duet stores a per-receiver **offset** (ms) that shifts the slave ahead of the master. See [Architecture → Optical calibration](docs/ARCHITECTURE.md#optical-calibration) for the method.

**Sync playback devices → Mac camera** (or `duet optical`):

1. Both players hold colour cards (red projector, green second screen); you get a **camera snapshot** to confirm both screens are fully in frame.
2. Duet measures how much projector light leaks into each camera region, then measures the second screen independently.
3. Distinct grayscale codes play on both screens. Duet separates their mixed light, estimates each code's arrival time, applies the offset, and verifies the residual.
4. Start a 60 fps or slow-motion phone recording with both displays visible.
5. The validation timers run, then both clips enter an encoded `FREEZE` frame.
6. Scrub the phone recording frame by frame. Save only if both displays enter `FREEZE` in the same phone frame and show the same source frame number.

The projector code is limited to 60% video luma so it is less likely to overpower the camera. Timing remains grayscale—red/green are only identification cards because camera white balance and display color processing make chroma unreliable.

Point the camera so both screens are **side by side, same height**. Continuity Camera (unlocked iPhone) works. Dim lights; turn off projector dynamic contrast. If calibration cannot separate the optical paths, it reports saturation, signal-to-noise, or projector-spill measurements instead of a generic weak correlation.

The final freeze transition checks relative screen timing to one phone-video frame. Matching final frozen values alone is insufficient: an incorrect offset can still let both players eventually reach the same hold frame. This check cannot measure absolute display latency because camera latency is unknown.

### By eye

A white bar sweeps both screens every 2 s — nudge until the bars line up. Good to ~one frame (~42 ms); the camera method is more precise.

Offsets are stored in config under `offsets`, keyed by AirPlay display name, e.g. `"MB16AWP": 120`.

---

## Plex

Browse shared or owned Plex libraries, download to `~/.config/duet/plex-downloads/`, then play like any local file.

```bash
npm run duet -- plex sign-in
npm run duet -- plex servers
npm run duet -- plex search dune
npm run duet -- plex search --refresh
npm run duet -- plex download <ratingKey>
```

Sign-in opens plex.tv in your browser (Google, Apple, 2FA). Tokens and settings (`downloadDir`, `cacheMaxAgeMs`, `lastServer`) live under `"plex"` in config.

---

## Network test

```bash
npm run duet -- nettest
npm run duet -- nettest --kodi 192.168.1.74 --screen 1 --seconds 20
```

Reports:

- **Mac wifi** — 5 GHz vs 2.4 GHz
- **Projector** — Kodi JSON-RPC round-trip time
- **HTTP pull** — throughput while Kodi streams a synthetic 540p test clip from the Mac
- **AirPlay** — macOS mirror stats (Screen Mirroring must already be on)
- **Contention** — HTTP + AirPlay together on the same radio

---

## Transcoding

Very large or high-bitrate files can be re-encoded to a 1080p sidecar (`.1080p.mkv`) before playback, using VideoToolbox on the Mac. Thresholds and output settings are under `"transcode"` in config; the menu prompts when a file exceeds them.

---

## Command reference

```bash
duet                              # interactive menu
duet play <file> --kodi <host>    # dual-screen playback
duet discover                     # find projector and AirPlay displays
duet probe --kodi <host>          # verify Kodi JSON-RPC
duet displays                     # list macOS displays and --screen indices
duet cameras                      # list cameras for optical calibration
duet optical                      # camera calibration (CLI)
duet nettest                      # network health check
duet plex sign-in | search | download ...
duet selftest <file>              # sync two mpv windows locally (no projector)
duet sim                          # controller simulation (no hardware)
duet screentest <file> --screen <n>   # isolate AirPlay frame health
duet airplay-stats                # macOS AirPlay pipeline counters
```

Use `npm run duet -- <command>` when running from the repo without a global install.

Common `play` flags: `--screen <n>`, `--offset <ms>`, `--windowed`, `--no-mirror-stalls`, `--airplay-stats`.

---

## Configuration

`~/.config/duet/config.json`:

```json
{
  "kodiHost": "192.168.2.143",
  "kodiPort": 8080,
  "kodiUser": "kodi",
  "kodiPass": "...",
  "screen": 1,
  "offsets": { "MB16AWP": 120 },
  "mirror": { "height": 540 },
  "nettest": { "height": 540 },
  "transcode": { "maxWidth": 1920, "maxHeight": 1080 },
  "plex": { "token": "...", "downloadDir": "..." }
}
```

| Key | Purpose |
|---|---|
| `kodiHost` | Projector IP (auto-discovered and updated) |
| `screen` | mpv fullscreen display index for the slave |
| `offsets` | Per-receiver calibration in ms |
| `mirror.height` | Scale AirPlay mpv to this height (default 540; `0` = native) |

Drift logs from playback and calibration land in `logs/` as CSV.

---

## Stall handling

When the projector's stream hiccups, the slave **mirrors the stall** — pause mpv, resume after paying back accumulated lead. See [Architecture → Stall mirroring](docs/ARCHITECTURE.md#stall-mirroring).

---

## Diagnosing AirPlay stutter

Three different faults look the same. Measure instead of guessing:

```bash
npm run duet -- screentest <file> --screen 1
npm run duet -- airplay-stats --seconds 25
npm run duet -- play <file> --kodi <host> --screen 1 --airplay-stats
```

- **screentest** — mpv frame counters up to the compositor
- **airplay-stats** — encoder vs sink drops in macOS's mirror pipeline
- **play --airplay-stats** — both paths contending on the radio during a real session

If all counters are zero, slow pans may show 3:2 pulldown judder (23.976 fps on a 60 Hz panel) — inherent to the display, not dropped frames.

### 3:2 judder: what was tried (and rejected)

The Apple TV AirPlay display is fixed at 60 Hz, so 24 fps film shows frames for 3,2,3,2 refreshes and pans judder. Attempts to smooth it on the second screen, all measured on a 1080p HEVC 10-bit file at 540p on an M1 Max (Dec 2026):

| Approach | Standalone | In sync | Verdict |
|---|---|---|---|
| ffmpeg `framerate=fps=60` blend (`--vf`, needs `--hwdec=videotoolbox-copy`) | 60 fps, 0 drops, ~40–90% of one core | At speed 1.002 drops ~1 blended frame / 5 s; the controller changes rate ~4–12×/s, so visible jumps | Worse than judder |
| Blend + "loose sync" (hold exactly 1×, correct at ±0.5% only past ±35 ms, hysteresis to 5 ms) | — | Simulated fine (>85% of time at 1×), but in a real session looked worse than plain judder | Worse |
| mpv `--interpolation --tscale=oversample` with `--video-sync=display-vdrop` | No drops | Does not follow commanded `speed` (1.002 → 0.995 measured), breaks rate control; delayed frames | Unusable |
| Same with `display-resample` / `display-desync` | — | Ignores `speed` (see note at `--video-sync` in `src/players/mpv.ts`) | Unusable |
| `minterpolate` / SVP motion interpolation | — | Not real-time for HEVC 10-bit in software | Not tried |

Why it fails: on a 60 Hz panel a 60 fps stream has no slack, so any rate correction ≠ 1× must skip or repeat a whole (blended) frame. Plain 24 fps absorbs the same corrections inside the 3:2 cadence invisibly. In real sessions the commanded rate is exactly 1× only 0–9% of the time.

The real fix is a second display that can run at 24/48 Hz (HDMI, or a receiver with match-frame-rate), not more processing.

---

## Development

```bash
npm run typecheck
npm test
npm run duet -- selftest ~/Movies/clip.mkv --seconds 60   # local dual-mpv sync test
npm run duet -- sim --skew 40 --latency 30 --seconds 90    # controller simulation
```

`selftest` validates mpv IPC, HTTP range serving, the estimator, and the controller on one machine. `sim` runs against fake players with configurable skew, latency, and stalls.
