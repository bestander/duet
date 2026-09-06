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

## Measured

On real hardware (Mars 3 + Kodi 21.2 as master, muted local mpv as slave, 5GHz,
8Hz polling): **18.8 ms mean error, 93% of samples within 25 ms, 100% within
40 ms**, converging in about 25 seconds.

**5GHz is a hard requirement.** On 2.4GHz 802.11n the projector played at
0.60-0.89x real time with 530 ms JSON-RPC latency; the same code on 802.11ac
gave 0.9988x and 8 ms.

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

## Calibration

AirPlay adds a large, roughly constant latency the software cannot see from the
inside. Once, per setup: play anything, watch both screens, and hold `→` until
they match. That offset is the number to remember.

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
