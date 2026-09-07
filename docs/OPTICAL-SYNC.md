# Optical time sync — measuring the offset between two screens

**Status: Mac-camera calibration is built.** `sauna optical` / **Sync devices →
Mac camera** captures via AVFoundation, labels each screen by lighting it
alone, then cross-correlates the 10 s and 1 s triangles. The 0.25 s stage and
a long stability hold are not built yet.

The motivation is the "Latency" section of the [README](../README.md).

---

## 1. Why this is needed

The sync loop keeps two *playback clocks* within ~19 ms. That is not the same as
the two pictures agreeing. Between the numbers the software reads and the light
a viewer sees lies a chain nobody has measured:

```
slave:   mpv time-pos -> compositor -> AirPlay H.264 encode -> wifi
                      -> EZCast receive buffer -> decode -> panel scanout
master:  Kodi reported position -> ~205ms telemetry staleness
                      -> decode -> DLP scanout
```

```
true on-screen offset = loop error + (slave display latency - master display latency)
```

We control the first term and know nothing about the second. No software on the
Mac can observe photons, so the only way to close this is to *look* at both
screens with an instrument. Hence a camera.

**The primary question is not "what is the offset".** It is **"is the offset
stable?"** If it holds steady, one calibration constant lasts forever and this
project is essentially finished. If it wanders, no open-loop calibration can
work and a continuous feedback loop becomes mandatory. That answer determines
how much work remains, so it comes first.

---

## 2. Principle

Play the *same* test clip through the normal pipeline, so both screens are
driven exactly as they are during a film. The clip modulates **full-screen
luminance** over time. The camera sees both screens in one exposure; each
screen's mean brightness at that instant encodes where in the pattern it is.
The lag between the two brightness traces is the offset.

Three properties make this work, and each was chosen against a specific failure:

**Whole-screen luminance is the observable — not the position of anything.**
This removes all geometry. No edge localisation, no perspective correction, no
sub-pixel work. It survives defocus and keystone, because blurring a region does
not change how much light it emits. The projector image on a wall is large,
possibly soft and trapezoidal; averaging pixels does not care.

**Luma, not chroma.** AirPlay encodes H.264 in 4:2:0, so chroma is subsampled
and luma is not. A white-on-black pattern passes through the mirror intact. It
also sidesteps colour calibration between a DLP projector and an LCD panel,
which disagree about colour far more than about brightness, and it keeps the
Mars 3's spinning colour wheel out of the measurement path entirely.

**Cross-correlation, not comparison.** The two screens have different gamma,
brightness and response. Their traces will not match in amplitude even at
perfect sync. Cross-correlating the two traces recovers the *lag* independent of
each screen's gain and offset — those distort amplitude, not timing. Fit a
parabola to the correlation peak for sub-sample precision.

---

## 3. Signal design

**Waveform: triangle, not sawtooth.** A sawtooth's snap-back is a discontinuity;
precision degrades badly and asymmetrically near the wrap. A triangle is
continuous, so precision is uniform across the cycle. The two-fold direction
ambiguity a triangle introduces is resolved by the coarse stage.

**Amplitude: 25%–75% grey, not 0–100%.** A screen swinging fully black to fully
white moves total scene brightness enormously and the camera's auto-exposure
will hunt. Worse, AE is global, so it couples the two screens and injects a
spurious common signal into exactly the traces being correlated. Half amplitude
keeps plenty of signal and keeps AE quiet.

**Also z-score each trace** over a sliding window before correlating. Residual AE
is a slow multiplicative gain; normalising amplitude removes it and leaves
timing untouched.

**Per-frame change must stay large.** H.264 encoders can sit on a slowly
changing field, holding a frame until the delta crosses a quantisation
threshold — injecting a variable delay of several frames into the measurement
itself. The measured mirror submits ~24 frames/sec only when content changes, so
this is a live risk. Every stage below changes brightness by at least several
percent per frame, which forces a real encode each frame.

---

## 4. The test clip

The pattern is a **pre-rendered video file, played through the ordinary
pipeline** — `sauna play` serves it over HTTP for Kodi to pull, and mpv plays it
locally into AirPlay. Nothing about the measurement path is special.

This is a requirement, not a convenience. Injecting the pattern any other way —
overlaying it on mpv, casting a separate stream to the projector, driving the
screens outside the normal flow — bypasses part of the chain and measures a
latency that is not the one we care about. The whole point is that the pattern
experiences exactly what a film experiences: the same HTTP pull, the same Kodi
decode, the same compositor, the same AirPlay encode, the same receiver buffer.

**The sync loop runs during the measurement.** It keeps the two playback clocks
aligned to ~19 ms, so whatever the camera measures is the *display-path
difference alone* — which is precisely the unknown term. Then set `--offset` to
the measured value and re-measure: the residual should null.

### Generating it

A flat full-frame grey whose level follows a triangle wave. With ffmpeg, the
level is an expression in `T` (seconds):

```
ffmpeg -f lavfi -i "nullsrc=s=1280x720:r=24000/1001:d=900" \
  -vf "geq=lum='64+128*abs(2*mod(T/P,1)-1)':cb=128:cr=128" \
  -c:v libx264 -crf 12 -g 1 -pix_fmt yuv420p stage.mkv
```

`P` is the stage period (10, 1, 0.25). Untested — treat as a starting point.

### Four things that will corrupt the measurement

**1. Source encoding must not smear the pattern in time.** A slowly changing
flat field is exactly what an encoder likes to skip. If frame N is not *exactly*
the intended brightness, the timing is wrong before the signal even leaves the
Mac. Encode all-intra (`-g 1`) at high quality so every frame stands alone and
is independently exact. A flat field costs almost nothing to store even that
way.

Note the AirPlay re-encode is a different matter — it must *not* be worked
around, because its delay is part of what we are measuring.

**2. Projector picture processing must be off.** Dynamic contrast, adaptive
iris, eco brightness modes and noise reduction all adjust output brightness in
response to content. A luminance-encoded signal fed to a display that
second-guesses luminance produces confident nonsense. Check the Mars 3's picture
settings before the first run, and treat an unexplained non-linearity in one
screen's trace as this until proven otherwise. Frame interpolation should be off
too — it invents frames, which is a timing change.

**3. Match the real content frame rate — 23.976fps, not 60.** Tempting to use a
higher rate for a smoother ramp, but the AirPlay pipeline's behaviour depends on
submit rate: we measured ~24 submits/sec on the mirror, and a 60fps source would
change the encoder's workload and plausibly its latency. A measurement at 60fps
would be a measurement of a system we do not run. If stage 3's precision
disappoints, a 60fps variant is worth trying as a diagnostic, with that caveat
attached.

At 23.976fps, stage 3's 0.25 s period gives only ~6 frames per cycle. That is a
coarse staircase, but not a limit on precision: both screens show the *same*
staircase, so correlation recovers the lag from its shape, not from its step
size.

**4. Long enough to answer the stability question.** The point of the exercise
is a trace over ~10 minutes, so render 15 minutes rather than looping — a loop
introduces a seam, and the two players will not seam at the same instant.

---

## 5. The ladder

Resolution comes from slope: **time error = luminance error ÷ slope**, and slope
is proportional to 1/period. A faster ramp measures time more precisely. But a
faster ramp also wraps sooner, so it can only be used once the offset is already
bracketed. Hence coarse to fine.

| stage | period | unambiguous range | expected resolution |
|---|---|---|---|
| 1 | 10 s | ±5 s | ~50–100 ms |
| 2 | 1 s | ±500 ms | ~5–10 ms |
| 3 | 0.25 s | ±125 ms | ~1–3 ms |

**The ladder stops at the camera, not at a target number.** The webcam is
1280x720@30fps with no faster mode, so Nyquist caps modulation at 15 Hz and
several samples per cycle means a practical floor around 4–5 Hz. Stage 3 sits at
4 Hz. That already resolves far finer than one 60 Hz display refresh (16.7 ms),
which is itself the floor below which adjusting the offset stops changing what
is on screen at any given instant. So stage 3 is the end; there is nothing to
gain from a stage 4.

### Unwrap safety

The rule each stage must satisfy: **the new stage's ambiguity window must exceed
the previous stage's error bar.** 10 s → 1 s → 0.25 s satisfies this with
margin.

The failure mode is nasty and must be guarded explicitly: if a stage's error is
worse than expected and the next stage's window is too small, it unwraps into
the *wrong cycle* and locks onto an offset wrong by exactly one period — while
looking perfectly converged. A tight residual on a wrong answer is
indistinguishable from a right one unless checked.

Two guards, both cheap:

1. **Consistency check.** Each stage's measurement must agree with the previous
   stage's estimate within that stage's error bar. A disagreement of about one
   period means a bad unwrap: abort, do not proceed.
2. **Apply and re-measure.** Apply the correction, measure again at the same
   stage. The residual should fall to ~0. If it settles on a non-zero constant,
   the unwrap was wrong.

Guard 2 doubles as closed-loop verification of the whole chain.

---

## 6. Physical setup

**Both screens side by side, at the same height, both in frame.** Not stacked.

Rolling shutter is the reason. The sensor exposes row by row over ~1/30 s, so
two screens at different heights are sampled up to 33 ms apart — a systematic
error the same size as the thing being measured. Side by side puts them on the
same rows.

**Measure twice with their positions swapped, and average.** Any residual
rolling-shutter term flips sign between the two runs and cancels; the real
offset does not. This also catches a whole class of setup mistakes.

Other practical notes:

- Room light low enough that the projector is not washed out, high enough that
  the ZenScreen is not the only bright object driving AE.
- Both screens should fill a decent share of the frame — a few hundred pixels
  across each is plenty, since the measurement averages over the whole region.
- Camera on something rigid. Motion during a run adds noise; motion between the
  two swap runs does not matter, since each is analysed independently.

---

## 7. Pipeline

1. **Generate** the three test clips (§4).
2. **Play** through the ordinary `sauna play`, with the sync loop running, so the
   measurement traverses the real pipeline and isolates the display-path
   difference.
3. **Capture** via `ffmpeg -f avfoundation -framerate 30 -i "0"`, timestamped.
4. **Detect the two screen regions** once, at the start: play a bright field,
   threshold, take the two largest connected components as the regions. Fixed
   for the rest of the run.
5. **Extract** mean luminance per region per frame → two time series.
6. **Correlate**: z-score both, cross-correlate, parabolic fit on the peak,
   convert lag to milliseconds.
7. **Ladder** through the three stages with the guards from §5.
8. **Hold** at stage 3 for several minutes, logging the offset continuously.

Output: the offset, its error bar, and — the point of the exercise — a trace of
how it moves over time.

---

## 8. Reading the result

| observation | meaning | consequence |
|---|---|---|
| offset flat within a few ms over ~10 min | AirPlay latency is constant | one calibration constant, stored per receiver; project essentially done |
| offset drifts slowly | receiver clock differs from source | periodic re-calibration, or fold the measurement into the control loop |
| offset jumps around | AirPlay is re-buffering or adapting | open-loop calibration cannot work; continuous feedback required |
| offset > 500 ms | large buffering in the receiver | check whether stage 1's ±5 s range was actually needed; consider whether the AirPlay path is viable at all |

The third and fourth rows are the ones that would change the architecture — they
are the argument for either closing the loop on photons continuously, or for
removing the asymmetry by giving the second screen a player of its own (see
PLAN.md §2 option C, and the README's next-steps list).

---

## 9. Extension: continuous measurement during a film

The ladder needs a test pattern, so it is a calibration tool, not something that
runs while watching. But the same correlation machinery pointed at **ordinary
film content** needs no pattern at all: both screens show the same film, so mean
luminance per region gives two traces whose lag is the offset. Scene cuts supply
strong features.

Precision is worse — film is not designed for this, and quiet scenes carry
little information — but a parabolic fit on the correlation peak should still
land well under one camera frame. Good enough to *detect drift* even if not to
calibrate from cold.

That combination is the endgame: the ladder for an accurate cold-start constant,
luminance correlation to notice when it stops being true.

---

## 10. Rejected alternatives

**Flash matching.** Flash both screens, compare which camera frame it lands in.
Resolution is one camera frame, 33 ms — larger than the loop error already
achieved, so it measures nothing new.

**Sweeping bar (position encodes time).** Works, and was the first proposal, but
requires localising an edge on a projected image that may be soft and
keystoned — edge detection plus perspective correction plus per-screen
normalisation. Whole-region luminance needs none of that.

**Hue sweep (colour encodes time).** Rejected on three counts: AirPlay's 4:2:0
subsampling degrades chroma but not luma; DLP and LCD disagree about colour far
more than brightness, requiring cross-display colour calibration; and the Mars
3's colour wheel puts a sequential-colour device in the measurement path.

**Pseudorandom luminance sequence (m-sequence).** Signal-processing-wise the
strongest option: a sharp autocorrelation peak gives wide unambiguous range and
fine resolution simultaneously, which is what the ladder achieves in stages.
Held in reserve — the ladder is preferred here only because each stage is
independently verifiable and debuggable by eye, which matters more than
elegance for a rig that has to be trusted.

**Phone camera at 240 fps.** Better raw temporal resolution and useful as a
one-off sanity check on the webcam rig. Rejected as the primary method because
it cannot be automated, so it can neither answer the stability question nor ever
become a feedback loop.

---

## 11. Open questions

- Does the EZCast receiver hold a constant buffer, or adapt it under load? This
  is what the stability trace answers, and everything else depends on it.
- Does the offset change when the projector's stream and the mirror contend for
  the same radio? Every measurement so far was taken with only one of the two
  active. Worth running the ladder with and without the projector pulling.
- Does the AirPlay display resolution (currently 960x540) change the latency?
  Higher resolution means more to encode and send.
- How much does the Mac being on Ethernet change any of the above?
