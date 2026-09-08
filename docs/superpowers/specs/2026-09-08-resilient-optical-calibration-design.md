# Resilient Optical Calibration

## Goal

Measure the relative display latency of the Kodi projector and AirPlay screen when projector light spills onto the second screen and the two displays have very different brightness.

Calibration should complete automatically with the built-in Mac camera when both screens remain visible. When measurement is impossible, it should identify the failed signal-quality check instead of reporting only a weak correlation.

## Why the Current Signal Fails

The current calibration plays the same grayscale triangle on both screens and averages camera luma inside one mask per display. Projector spill makes the second-screen mask contain a mixture of both displays. A dominant projector can flatten or replace the second screen's apparent waveform. Camera auto-exposure and clipping can make either trace nearly constant, producing `r=0.00`.

Opposite phasing alone does not solve this. Spill can cancel the weaker direct signal and periodic waveforms remain ambiguous. Red/green timing signals are also unreliable because camera white balance, projector color processing, DLP behavior, and AirPlay chroma subsampling alter chroma. Color remains useful for screen identification only.

## Signal Design

Generate separate projector and second-screen calibration clips. Their timing sections contain deterministic, orthogonal grayscale codes with low cross-correlation over every plausible display delay.

Both codes:

- use smooth transitions compatible with 24 fps playback and 30 fps camera capture;
- have zero-mean variation around a moderate gray baseline;
- are long enough to produce an unambiguous peak over the supported lag range;
- share a common media timeline so synchronized player PTS provides their common time reference.

The projector clip uses a conservative luma range, initially 20–60%, to avoid dominating camera exposure. The second-screen clip uses a wider range, initially 20–85%, to preserve signal-to-noise ratio. These limits control video stimulus, not the projector's hardware lamp setting.

The existing full-frame red projector and green second-screen cards remain for framing and identity.

## Measurement Flow

1. Open the projector-specific clip in Kodi and the screen-specific clip in mpv.
2. Hold the red and green cards and capture the framing preview.
3. Detect both display regions and erode each mask to its interior. This avoids borders, wall spill, subtitles, and reflections near screen edges.
4. Play a short source-characterization section:
   - projector code varies while the second screen holds constant;
   - second-screen code varies while the projector holds constant.
5. Estimate the two-by-two optical mixing matrix. Each camera region may contain direct projector light, direct screen light, and cross-talk from the other display.
6. Validate exposure, dynamic range, noise, and matrix conditioning.
7. Synchronize player clocks, play both orthogonal timing codes, and capture one camera sequence.
8. Recover the two source traces using the mixing model.
9. Correlate each recovered trace with its known code and estimate its camera arrival time with sub-frame peak refinement.
10. Subtract the two arrival times to obtain relative display latency.
11. Apply the offset and run an independent residual check.

The expected extra duration is 10–15 seconds.

## Components

### Clip generation

`src/optical/clip.ts` produces versioned projector and screen clips. It exports their paths, common timeline, code definitions, luma ranges, and expected samples.

### Camera capture

Camera capture retains grayscale frames for timing. RGB is unnecessary for delay estimation. Existing hard timeouts remain in place.

### Region detection

Red/green cards identify the displays. Timing uses eroded interior masks derived from those regions. Detection reports area and separation as before.

### Signal analysis

A focused analysis module owns:

- code generation;
- signal normalization;
- mixing-matrix estimation and inversion;
- saturation, dynamic-range, SNR, and conditioning checks;
- delay estimation against a known code;
- residual validation.

It has no player, camera, filesystem, or TUI dependencies and can be tested with synthetic traces.

### Orchestration

`src/optical/run.ts` coordinates players, capture, analysis, offset application, and progress reporting. `startPlayback` gains an optical-only way to provide distinct source files for Kodi and mpv without changing normal playback behavior.

## Diagnostics and Failure Handling

Calibration stops before producing an offset if any of these conditions fail:

- camera clipping exceeds the allowed fraction;
- either source's recovered modulation is too small relative to noise;
- masks overlap or are too small after erosion;
- the optical mixing matrix is ill-conditioned, meaning the camera cannot distinguish the sources;
- a code-correlation peak is weak or ambiguous;
- the residual check exceeds the allowed error.

Messages include measured values and a specific remedy. Examples:

- `projector region saturated in 31% of samples; reduce projector brightness or angle the camera away from the lens`
- `second-screen signal is 1.4× camera noise; move the camera closer to the screen`
- `projector spill is 4.8× the direct screen signal; change camera angle or use By eye`

The current by-eye calibration remains the fallback.

## Tests

Unit tests synthesize camera observations from two delayed codes and a configurable mixing matrix. They cover:

- no leakage and known positive/negative delays;
- projector leakage stronger than the direct second-screen signal;
- unequal display brightness;
- camera noise and moderate clipping;
- weak second-screen signal;
- singular or poorly conditioned mixing matrices;
- ambiguous or incomplete captures;
- residual offset recovery.

Clip tests verify stable paths, timeline alignment, distinct code identities, luma limits, and low code cross-correlation.

Integration-level orchestration tests use fake players and injected camera frames where practical. Existing typecheck and test suites must remain green.

## Scope

This change does not attempt to control camera exposure, projector lamp power, AirPlay configuration, or macOS display state. It controls calibration-video luma, separates mixed optical signals in software, and provides actionable failure diagnostics.
