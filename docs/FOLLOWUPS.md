# Follow-ups and open questions

What is not done, not measured, or known to be imperfect. Design context: [ARCHITECTURE.md](ARCHITECTURE.md). Usage: [README](../README.md).

---

## Critical measurements (gate confidence in calibration)

These determine whether a stored per-receiver offset is enough, or whether the architecture must change.

| Item | Status | Why it matters |
|---|---|---|
| **AirPlay offset stability over a full film** | Not measured | If latency wanders, open-loop calibration cannot hold |
| **Dual-stream radio contention** | Partially — `nettest` can run HTTP + AirPlay together; not characterised over a feature length | Mac serves file + mirror on one radio |
| **Offset under projector + mirror load** | Not measured | Optical runs so far with both paths active, but no long trace |

**Kill criterion:** if AirPlay jitter to the portable monitor exceeds ±100 ms and wanders, cable the second screen (USB-C DP) rather than engineering around it in software.

---

## Optical calibration

| Item | Notes |
|---|---|
| 0.25 s ladder stage | Designed for ~1–3 ms; not built |
| Multi-minute stability hold | The main unanswered question: does offset stay flat? |
| Continuous in-film measurement | Correlate ordinary luma during playback to detect drift — designed, not built |
| Swap-and-average runs | Rolling-shutter cancellation — documented, not automated |
| Kodi telemetry staleness bias | ~102 ms average (half of 205 ms quantum) — not corrected in loop |

---

## Controller and session robustness

Known issues that worsen stalls and seeks but do not explain large on-screen disagreement:

- Integrator winds up while P term is clamped
- `masterEst` not reset on stall/unpark — frozen segment stays in the fit
- Gains tuned against 1 ms position quantum; hardware is ~205 ms
- Lost Kodi connection reported forever — no reconnect, no auto-pause
- Mac can sleep mid-film — no `caffeinate` / power-save blocker
- No resume-from-last-position across sessions

---

## Network and hardware

| Item | Notes |
|---|---|
| Mac on Ethernet | Removes file stream from Wi‑Fi radio; not re-measured end-to-end |
| AirPlay resolution vs latency | Default mirror scale 540p (`mirror.height`); effect on latency unknown |
| Kodi read-ahead tuning | `advancedsettings.xml` on Android — documented in Kodi wiki; user-tunable |
| EZCast buffer behaviour under load | Does receiver adapt buffer size? |

---

## Product gaps

| Item | Notes |
|---|---|
| Electron tray UI | Originally planned; terminal UI shipped instead — sufficient for now |
| Plex direct-play URL streaming | Download-to-local shipped; stream-without-download not built |
| Reconnect / resume | Projector drop mid-film needs manual restart |
| ADB launch fallback | Kodi-free URL intent — documented as fallback, not implemented |

---

## Experiments worth running

1. **Feature-length stability** — calibrate, play 90+ min, re-run `duet optical` check pass only; log whether leftover drifts.
2. **`nettest` during playback** — contention numbers with real film bitrate.
3. **Ethernet Mac** — repeat loop benchmarks and optical leftover.
4. **Half-quantum bias correction** — add ~102 ms to master estimate; verify against optical ground truth.
5. **Runtime quantum estimation** — survive different Kodi versions without hardcoding 205 ms.

---

## If calibration fails architecturally

If offset jumps or drifts during normal viewing:

1. **Close the loop on photons** — continuous luma correlation during the film (see ARCHITECTURE.md).
2. **Remove AirPlay asymmetry** — cheap Android stick + HDMI on the portable monitor; both endpoints become pull-based players with symmetric, measurable paths.
3. **Cable the second screen** — simplest; see ARCHITECTURE.md alternatives.
