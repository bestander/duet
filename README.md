# sauna-vlc

Play one movie on two screens at once, in sync: a **Nebula Mars 3** projector
(master) and an **ASUS ZenScreen Go MB16AWP** fed by AirPlay from a MacBook
(slave). No cables to either screen.

Design and reasoning: [docs/PLAN.md](docs/PLAN.md). This is **M1**, the CLI.

## How it works

The Mac plays two independent roles, on two independent channels:

| | channel | carries |
|---|---|---|
| **bytes** | plain HTTP on :8099, range requests | the movie, *pulled* on demand by the projector |
| **control** | Kodi JSON-RPC on the projector | open / seek / play / pause, and position readback |

The projector decodes for itself, so it reports its **renderer's** clock — the
only position measurement a control loop can honestly use. A muted local `mpv`,
fullscreen on the AirPlay'd monitor, is steered to match it by a PI loop on
playback rate. The master free-runs and is never corrected.

Audio comes from the projector only. Two audio sources 20 ms apart comb-filter
and sound broken; two *video* sources 100 ms apart are nearly invisible.

## Setup

```bash
brew install mpv
npm install
```

On the Mars 3, install **Kodi** from the Play Store. Then in Kodi:

1. **Settings → System**, and click the settings-level indicator at the
   bottom-left until it reads **Advanced** — the Control options are hidden at
   Basic level.
2. **Services → Control**, and enable:
   - *Allow remote control via HTTP* (port 8080), with a username (`kodi`) and
     a password — Kodi 19+ effectively requires one
   - *Allow remote control from applications on this system*
   - *Allow remote control from applications on other systems*

Kodi's web server only runs while Kodi is in the foreground.

Then find the projector and check what is listening:

```bash
npm run sauna -- discover
```

It sweeps the subnet for the ports that matter, cross-references Bonjour for
friendly names, then re-probes each host it found to confirm. Both halves are
needed: mDNS responses are bursty and some receivers never advertise the service
they are actually running, while a port sweep knows addresses but not names.
Everything here is DHCP-assigned and the wifi MACs are randomised, so discover
rather than hardcode.

```bash
npm run sauna -- probe --kodi 192.168.1.74
```

If Kodi does not answer, `probe` port-scans the device and says whether the
fault is the network or Kodi. Note Kodi's web server only runs **while Kodi is
running in the foreground** on the projector.

## Use

```bash
npm run sauna
```

Opens a menu:

- **Play movie** — arrow-key file browser (folders and video files only, starting
  where you left off), then plays with the saved offset applied.
- **Download from Plex** — sign in to Plex, search a cached library listing, download
  the file locally, then play through the normal dual-screen pipeline.
- **Sync playback devices** — finds the projector, checks the second screen, then
  measures the on-screen offset with the Mac camera (or a by-eye sweeping bar).
  The offset is saved per receiver.
- **Test network** — checks 5 GHz wifi, Kodi latency, HTTP throughput to the
  projector, AirPlay mirror health, and both streams at once.

The projector and second screen are located *while you browse*, since a subnet
sweep plus Bonjour takes about as long as choosing a film. If either is missing
by the time you pick one, you get this instead of a failure:

```
Devices not ready

  ✗ Projector      not found
  ✓ Second screen  MB16AWP

  Projector:
    On the projector, open Kodi and leave it in the foreground.
    Settings > System: set the level (bottom left) to Advanced.
    Settings > Services > Control: enable all three remote options.

  Check again
  Back to menu
```

Fix the problem, choose **Check again**, and it re-runs the search.

While playing:

```
  film.mkv
  MB16AWP  ·  offset +120ms
  space pause · ← → seek 30s (hold to accelerate) · r resync · q quit

  play    [.........o..........]   +3ms   offset +120ms   rate 1.0004
  master  ping 8ms   buffer 100%   11.4 Mbps   stalls 0
  slave   ping 1ms   rate

  [━━━━━━━━━ 15:35 ────────────────────────────────────── 1:29:58]
```

`←`/`→` seek 30 s, accelerating up to 5 minutes a step while held. Terminals
have no key-up event, so a release is inferred from the auto-repeat going quiet:
the seek is accumulated locally and committed once — one seek per gesture rather
than one per repeat, which the projector could not keep up with anyway.
Playback resumes automatically after a seek.

`↑`/`↓` adjust the offset by 50 ms without leaving the film (`,`/`.` for 10 ms).
**Up makes the second screen's picture arrive sooner**, which is the direction
that compensates AirPlay delay — the slave's target is `master + offset`, so a
larger offset drives it further ahead in the film. Any change is written back to
the stored calibration for that receiver when you stop, so a correction made
mid-film is kept.

Settings live in `~/.config/sauna-vlc/config.json`. Per-receiver sync offsets
from **Sync playback devices** (or ↑↓ during playback) are stored under
`offsets`, keyed by the AirPlay display name, e.g. `"MB16AWP": 120`.

## Plex

Browse shared or owned Plex libraries, download a title to
`~/.config/sauna-vlc/plex-downloads/`, then play it like any local file. Sign in
opens plex.tv in your browser (recommended — works with Google, Apple, and 2FA).

```bash
npm run sauna -- plex sign-in
npm run sauna -- plex servers
npm run sauna -- plex search dune
npm run sauna -- plex search --refresh
npm run sauna -- plex download <ratingKey>
```

In the interactive menu, choose **Download from Plex**. Tokens and optional Plex
settings (`downloadDir`, `cacheMaxAgeMs`, `lastServer`) live in config.json
under `"plex"`.

## Network test

Checks the paths that matter for dual-screen playback:

```bash
npm run sauna -- nettest
npm run sauna -- nettest --kodi 192.168.1.74 --screen 1 --seconds 20
```

Or choose **Test network** in the menu. It reports:

- **Mac wifi** — 5 GHz vs 2.4 GHz (5 GHz is required)
- **Projector** — Kodi JSON-RPC latency
- **HTTP pull** — throughput to the Mars while Kodi pulls a test file from the Mac
- **AirPlay** — macOS mirror stats (needs Screen Mirroring already on)
- **Contention** — HTTP + AirPlay together on the same radio

Ctrl-C works anywhere, including mid-scan and mid-playback: it stops the
projector, kills mpv, closes the media server, flushes the drift log and
restores the terminal. A second Ctrl-C exits immediately if any of that hangs.

The individual commands remain available for scripting and diagnosis:

```bash
npm run sauna -- play ~/Movies/film.mkv --kodi 192.168.1.74 --screen 1
```

**sauna cannot start AirPlay** — macOS exposes no API for it. Start mirroring by
hand first (Control Center → Screen Mirroring → the ZenScreen), then choose:

- **Extended display** → the ZenScreen is a second screen; pass `--screen 1`.
- **Mirror built-in** → it shows a copy of the Mac screen; leave `--screen` at
  its default of 0. Use this if macOS does not offer Extend for this receiver.

To see what macOS currently has, and the `--screen` index for each:

```bash
npm run sauna -- displays
```

`play` checks the index before launching anything and refuses a screen that does
not exist, rather than silently falling back to the built-in panel. Add
`--windowed` while developing.

Keys: `space` pause both · `←`/`→` offset ∓10 ms · `,`/`.` offset ∓100 ms ·
`r` hard resync · `q` quit.

The status line shows live drift, and every run writes a CSV to `logs/` for
tuning.

## Buffering and stalls

When the projector's stream hiccups, the naive behaviour is the worst one: the
slave plays on through the master's stall, ends up ahead by the whole stall
duration, and gets yanked back with a seek — a visible jump on the second screen
caused by a problem on the first.

Instead the session **mirrors the stall**: pause the slave, and resume it only
after paying back the surplus it accumulated while the stall was being detected.
Detection has two signals — Kodi's `cachepercentage`, which sees a stall coming,
and a frozen position, which only sees it afterwards and cannot react faster than
Kodi's ~205 ms reporting quantum allows.

Simulated with a 1.5 s stall every 15 s:

| | mean \|error\| | max | seeks |
|---|---|---|---|
| mirroring off | 930.9 ms | 1757 ms | 6 |
| mirroring on | 154.9 ms | 473 ms | **0** |

With no stalls the behaviour is unchanged (4.7 ms mean, no false positives).
`--no-mirror-stalls` restores the old behaviour for comparison.

Test it without hardware:

```bash
npm run sauna -- sim --stall-every 15 --stall-for 1.5 --quantize 205
```

The complementary lever is on the projector: Kodi's read-ahead cache, set in
`advancedsettings.xml` (`/sdcard/Android/data/org.xbmc.kodi/files/.kodi/userdata/`
on Android). Raising `readfactor` from its default of 4.0 speeds recovery, and
`memorysize` deepens the buffer — note Kodi allocates **3×** that value, so be
conservative on a device with modest RAM. Usefully, this costs nothing in
latency: the cache sits ahead of the decoder, so the reported position still
tracks the renderer and the picture is not pushed later.

## Diagnosing stutter on the AirPlay screen

Three different faults look identical to the eye. Measure rather than guess:

```bash
npm run sauna -- screentest <file> --screen 1     # mpv's own frame counters
npm run sauna -- airplay-stats --seconds 25       # macOS AirPlay pipeline
npm run sauna -- play <file> --kodi <host> --screen 1 --airplay-stats
```

`screentest` only sees as far as the macOS compositor. `airplay-stats` reads
macOS's own mirroring counters, which separate encoder stalls (`EncDrops`,
`EncQDrops` — the Mac is too slow) from sink overflow (`SinkODrops` — the
wireless link or the receiver is too slow). The third form measures during a
real session, which is the only time the mirror and the projector's stream
contend for the same radio.

If both report zero, what you are seeing is 3:2 pulldown judder: 23.976fps
content on a 60Hz display, most visible on slow pans. It is inherent, the
projector has it too, and no mpv setting removes it — `--interpolation` would,
but it requires the `display-sync` modes that silently break `speed`.

## Latency: what we measured, and what is still unknown

### What the sync loop actually controls

The loop keeps two *playback clocks* aligned. Measured on real hardware — Mars 3
running Kodi 21.2 as master, muted local mpv as slave, 5GHz, 8Hz polling:

| | |
|---|---|
| mean \|error\| after convergence | **18.8 ms** |
| within 25 ms | 93% of samples |
| within 40 ms | 100% of samples |
| time to converge from cold | ~25 s |

That is comfortably inside the ±40 ms target. It is also **not** the number that
matters to a viewer, for the reason in the next section.

### Findings that changed the design

**5GHz is a hard requirement.** On 2.4GHz 802.11n/20MHz (14 Mbps tx rate) the
projector played at 0.60–0.89× real time, JSON-RPC round trips ran 530 ms median
and 1381 ms worst, and the position fit had 1039 ms of residual. The identical
code on 802.11ac/80MHz (234 Mbps tx) gave 0.9988× playback, 8 ms median rtt and
58 ms residual. Nothing else on this list comes close to mattering as much.

**`--video-sync=display-resample` silently disables rate control.** It slaves
playback to the display's refresh clock: commanded 1.008 and commanded 0.992
*both* measured 1.0009 actual. The correction mechanism the whole design rests
on was doing nothing while appearing to work. mpv's default `audio` mode tracks
commanded speed to within 0.1 ms/s. Measure this by regressing position against
wall time, never by differencing two readings — mpv reports the displayed
frame's PTS, quantised to 41.7 ms at 23.976fps, which is larger than the effect
being measured and will tell you the wrong answer confidently.

**Kodi's position is quantised to ~205 ms** despite the API exposing a
milliseconds field. The residual rms of 58.3 ms matches 205/√12 = 59 ms exactly,
so the noise is pure quantisation: zero-mean, and therefore averageable by the
sliding-window fit. This is why polling rate buys accuracy — simulated at that
exact quantum, mean error is 10.5 ms at 2Hz, 8.0 ms at 4Hz, 4.1 ms at 8Hz. Each
RPC costs ~8 ms, so 8Hz is a 6% duty cycle.

**The mirroring path is not dropping frames in steady state.** macOS's own
counters report 0 encoder drops and 38 sink-overflow drops out of 547 frames,
all inside the first four seconds while the bitrate burst settles, then 20 clean
seconds at 10.8 Mbps. mpv independently reports 0 dropped and 0 delayed frames.

### The gap: clock sync is not picture sync

Everything above measures *playback positions reported by software*. Between
those numbers and the light a viewer actually sees lies an unmeasured chain:

```
slave:   mpv time-pos -> compositor -> AirPlay H.264 encode -> wifi
                      -> EZCast receive buffer -> decode -> panel scanout
master:  Kodi reported position -> its own ~205ms telemetry staleness
                      -> decode -> DLP scanout
```

Neither path's latency has been measured. They are certainly unequal, and the
AirPlay one is plausibly 100 ms–1 s. So:

```
true on-screen offset = loop error + (slave display latency - master display latency)
```

We control the first term to ~19 ms and know nothing about the second. **A loop
error of 19 ms does not mean the two pictures are 19 ms apart.** This is not a
flaw in the loop — no software on the Mac can observe photons — but it is the
reason a manual offset exists, and the reason "perfect synchronisation" is not
yet a claim this project can make.

One component of that gap is already identified and correctable: because Kodi's
position updates every ~205 ms, any reading is on average ~102 ms stale, so the
master's true position runs ahead of what it reports and the slave is driven
correspondingly late.

### What to try next, in order

1. **Measure the true offset optically.** **Sync playback devices → Mac camera** (or
   `sauna optical`) does this: both screens in one camera frame, luminance
   triangle, cross-correlation. A leftover of more than ~40 ms on the check pass
   means the camera setup is wrong, not that the loop is. Repeat with the camera
   locked down; the number that matters is whether it is *stable* across runs.
2. **Correct the telemetry-staleness bias.** Add half the measured position
   quantum to the master's estimate. Principled, and directly checkable against
   the optical measurement.
3. **Estimate the quantum at runtime** instead of assuming 205 ms, so the
   correction survives a different Kodi version or a different master player.
4. **Test offset stability over a feature-length run.** If the AirPlay latency is
   constant, one calibration lasts forever and the stored offset is sufficient.
   If it wanders, no open-loop calibration can hold and something in the next two
   items becomes necessary.
5. **Re-measure with the Mac on Ethernet.** Every result above was taken with the
   radio carrying the mirror alone or the file stream alone. In a real session
   both share it. Ethernet removes the file stream from the radio entirely and is
   a cable to the Mac, not to either screen.
6. **Close the loop on photons during a film.** Calibration is built;
   continuous feedback is not. Pointing the same correlator at ordinary movie
   luma (no test clip) is how you notice a wandering AirPlay buffer. Designed in
   [docs/OPTICAL-SYNC.md](docs/OPTICAL-SYNC.md).
7. **Or remove the asymmetry entirely.** The AirPlay unknown exists only because
   the ZenScreen has no player in it. A cheap Android stick driving it over HDMI
   would make both endpoints pull-based players with symmetric, measurable
   paths — and the hardest term in the equation disappears. Worth remembering
   that the software problem is a consequence of a hardware choice.

## Calibration

The two display paths have unequal, unmeasured latency (see above), so the loop
alone cannot put the two pictures together. **Sync playback devices** in the menu (or
`sauna optical`) plays a luminance triangle through the ordinary pipeline and
watches both screens with the Mac camera. Cross-correlation of the two brightness
traces is the offset; it is stored per receiver.

Point the camera so both screens are **side by side, at the same height**, then
leave it still. Continuity Camera (unlocked iPhone, same Apple ID) works as well
as the built-in webcam — `sauna cameras` lists what ffmpeg can open. The first
run may prompt for Camera permission in System Settings.

By-eye sweeping-bar calibration remains as a fallback. A leftover optical error
of more than about a frame after the check pass means the camera did not see two
clean ramps — lighting and projector “eco” modes are the usual cause.

Whether that offset **holds** over a feature-length run is still an open
measurement; the traces from a calibration land in `logs/optical-*.csv`.

## Self-test (no projector needed)

```bash
npm run sauna -- selftest ~/Movies/clip.mkv --seconds 60
```

Opens two mpv windows and syncs them: the master reads the file directly, the
slave pulls it over HTTP from our own media server. This exercises everything
except the projector -- mpv IPC, exact seeking, rate control, range requests,
the estimator and the controller.

Measured: 1.8 ms mean, 19.2 ms max. Note both players share one machine clock,
so this validates the plumbing, not the cross-device drift the integrator
exists to cancel.

## Without hardware

```bash
npm run sauna -- sim --skew 40 --latency 30 --seconds 90
```

Runs the controller against two simulated players. Gains are sweepable with
`--kp`, `--ki`, `--deadband`; noise with `--latency`, `--jitter`, `--quantize`.
This is how the current gains were chosen and how a broken earlier design was
caught.
