# Resilient Optical Calibration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace same-waveform optical calibration with source-specific grayscale codes that recover display latency despite projector spill and unequal brightness.

**Architecture:** Generate synchronized projector and AirPlay clips with distinct temporal codes. Characterize how each source contributes to both camera regions, invert that 2×2 mixing model, then estimate each source's arrival delay against its known code. Keep signal analysis pure and independently testable; orchestration only controls players and captures frames.

**Tech Stack:** TypeScript, Node.js, ffmpeg/libx264, AVFoundation camera capture, `node:test`

---

## File Map

- Create `src/optical/analysis.ts`: deterministic codes, signal fitting, mixing inversion, delay estimation, quality diagnostics.
- Create `tests/optical-analysis.test.ts`: synthetic leakage, brightness, clipping, noise, conditioning, and delay tests.
- Modify `src/optical/image.ts`: erode masks and measure mask area.
- Create `tests/optical-image.test.ts`: mask erosion tests.
- Modify `src/playback.ts`: optional distinct projector and screen source files.
- Modify `src/optical/clip.ts`: generate two versioned clips with shared timing.
- Create `tests/optical-clip.test.ts`: code/timeline/path invariants.
- Modify `src/optical/framing.ts`: use source-specific card timestamps.
- Modify `src/optical/run.ts`: characterize leakage, measure coded delay, apply offset, and verify residual.
- Modify `src/app.ts`: new progress phases and result diagnostics.
- Modify `src/cli.ts`: dual-clip startup and new result output.
- Modify `README.md` and `docs/ARCHITECTURE.md`: explain coded, spill-resistant calibration.

### Task 1: Pure coded-signal analysis

**Files:**
- Create: `src/optical/analysis.ts`
- Create: `tests/optical-analysis.test.ts`
- Reuse: `src/optical/correlate.ts`

- [ ] **Step 1: Write failing code-generation tests**

Add tests asserting deterministic, distinct, balanced 127-chip codes and low cross-correlation:

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CODE_CHIPS, projectorCode, screenCode, normalizedCorrelation,
} from '../src/optical/analysis.js';

describe('optical temporal codes', () => {
  it('generates deterministic, balanced, distinct codes', () => {
    const p = projectorCode();
    const s = screenCode();
    assert.equal(p.length, CODE_CHIPS);
    assert.equal(s.length, CODE_CHIPS);
    assert.deepEqual(projectorCode(), p);
    assert.notDeepEqual(p, s);
    assert.ok(Math.abs(p.reduce((a, b) => a + b, 0)) <= 1);
    assert.ok(Math.abs(s.reduce((a, b) => a + b, 0)) <= 1);
  });

  it('keeps source codes separable across plausible lags', () => {
    const p = projectorCode();
    const s = screenCode();
    let worst = 0;
    for (let lag = -30; lag <= 30; lag++) {
      worst = Math.max(worst, Math.abs(normalizedCorrelation(p, s, lag)));
    }
    assert.ok(worst < 0.35, `cross-correlation ${worst}`);
  });
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run: `node --import tsx --test tests/optical-analysis.test.ts`

Expected: FAIL because `src/optical/analysis.ts` does not exist.

- [ ] **Step 3: Implement deterministic balanced codes**

Create `src/optical/analysis.ts` with:

```ts
export const CODE_CHIPS = 127;
export const CHIP_SECONDS = 1 / 6;

function makeBalancedCode(seed: number): number[] {
  let x = seed >>> 0;
  const ranked = Array.from({ length: CODE_CHIPS }, (_, i) => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return { i, value: x >>> 0 };
  }).sort((a, b) => a.value - b.value);
  const out = new Array<number>(CODE_CHIPS).fill(-1);
  for (const { i } of ranked.slice(0, Math.floor(CODE_CHIPS / 2))) out[i] = 1;
  return out;
}

export const projectorCode = (): number[] => makeBalancedCode(0x51f15e);
export const screenCode = (): number[] => makeBalancedCode(0xa17c9d);

export function normalizedCorrelation(a: readonly number[], b: readonly number[], lag = 0): number {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const j = i + lag;
    if (j < 0 || j >= b.length) continue;
    ab += a[i]! * b[j]!;
    aa += a[i]! * a[i]!;
    bb += b[j]! * b[j]!;
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}
```

Tune only the fixed seeds if the cross-correlation test fails; do not weaken the threshold.

- [ ] **Step 4: Add failing synthetic recovery tests**

Define the public analysis contract in the test:

```ts
import {
  estimateSourceColumn, recoverSources, estimateCodeDelay,
  analyzeTimingCapture, OpticalSignalError,
} from '../src/optical/analysis.js';

it('recovers delay when projector spill exceeds direct screen light', () => {
  const matrix = [[90, 8], [65, 12]] as const;
  const projectorDelay = 2.25;
  const screenDelay = 5.5;
  const fixture = syntheticCapture({
    matrix, projectorDelay, screenDelay, noise: 0.8,
  });
  const result = analyzeTimingCapture(fixture);
  assert.ok(Math.abs(result.offsetSamples - (screenDelay - projectorDelay)) < 0.25);
  assert.ok(result.projectorR > 0.8);
  assert.ok(result.screenR > 0.8);
});

it('rejects a matrix that cannot distinguish the sources', () => {
  assert.throws(
    () => recoverSources([[1, 1], [2, 2]], [[], []]),
    (e: unknown) => e instanceof OpticalSignalError && e.code === 'ill-conditioned',
  );
});

it('reports weak recovered screen modulation', () => {
  const fixture = syntheticCapture({ matrix: [[80, 1], [60, 0.05]], noise: 2 });
  assert.throws(
    () => analyzeTimingCapture(fixture),
    /second-screen signal .* camera noise/,
  );
});

it('reports camera clipping with a measured percentage', () => {
  const fixture = syntheticCapture({ matrix: [[400, 8], [280, 12]], clip: true });
  assert.throws(() => analyzeTimingCapture(fixture), /saturated in \d+% of samples/);
});
```

The test-local `syntheticCapture()` must sample codes at 30 fps, apply fractional delays by linear interpolation, mix with the supplied matrix, add seeded deterministic noise, and optionally clamp to `[0, 255]`.

- [ ] **Step 5: Run tests and verify the analysis APIs fail**

Run: `node --import tsx --test tests/optical-analysis.test.ts`

Expected: FAIL on missing analysis exports.

- [ ] **Step 6: Implement fitting, inversion, and diagnostics**

Add these types and functions:

```ts
export type RegionPair = [projectorRegion: number[], screenRegion: number[]];
export type MixingMatrix = [[number, number], [number, number]];

export class OpticalSignalError extends Error {
  constructor(
    public readonly code:
      | 'saturated' | 'weak-signal' | 'ill-conditioned' | 'ambiguous-correlation',
    message: string,
  ) {
    super(message);
    this.name = 'OpticalSignalError';
  }
}

export interface TimingAnalysis {
  offsetSamples: number;
  projectorDelaySamples: number;
  screenDelaySamples: number;
  projectorR: number;
  screenR: number;
  condition: number;
  spillRatio: number;
}
```

Implement:

- `sampleCode(code, frameCount, fps, phaseSamples)` with linear edge interpolation;
- `estimateSourceColumn(observed, reference)` by scanning lag, fitting least-squares gain for both regions, and returning the two gains;
- `conditionNumber2x2(matrix)` and explicit determinant checking;
- `recoverSources(matrix, observations)` by subtracting each region mean and applying the matrix inverse;
- `estimateCodeDelay(trace, code, fps, searchSamples)` with normalized correlation and parabolic refinement;
- `analyzeTimingCapture(...)` with saturation `< 2%`, recovered SNR `>= 4`, condition number `<= 40`, and best correlation `>= 0.45`;
- actionable messages containing saturation percentage, SNR, or spill ratio.

- [ ] **Step 7: Run focused analysis tests**

Run: `node --import tsx --test tests/optical-analysis.test.ts`

Expected: PASS.

- [ ] **Step 8: Commit pure analysis**

```bash
git add src/optical/analysis.ts tests/optical-analysis.test.ts
git commit -m "Add spill-resistant optical signal analysis"
```

### Task 2: Interior screen masks

**Files:**
- Modify: `src/optical/image.ts`
- Create: `tests/optical-image.test.ts`

- [ ] **Step 1: Write failing erosion tests**

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { erodeMask, maskArea } from '../src/optical/image.js';

describe('optical mask erosion', () => {
  it('removes a border while preserving the screen interior', () => {
    const mask = new Uint8Array(7 * 7);
    for (let y = 1; y <= 5; y++) for (let x = 1; x <= 5; x++) mask[y * 7 + x] = 1;
    const inner = erodeMask(mask, 7, 7, 1);
    assert.equal(maskArea(inner), 9);
    assert.equal(inner[3 * 7 + 3], 1);
  });

  it('does not mutate the source mask', () => {
    const mask = new Uint8Array(25).fill(1);
    erodeMask(mask, 5, 5, 1);
    assert.equal(maskArea(mask), 25);
  });
});
```

- [ ] **Step 2: Verify the tests fail**

Run: `node --import tsx --test tests/optical-image.test.ts`

Expected: FAIL on missing exports.

- [ ] **Step 3: Implement mask helpers**

Add `maskArea(mask)` and `erodeMask(mask, width, height, radius)`. A pixel survives only when every pixel in its square radius is in bounds and set. Keep `largestBrightBlob()` unchanged.

- [ ] **Step 4: Run tests and commit**

Run: `node --import tsx --test tests/optical-image.test.ts`

Expected: PASS.

```bash
git add src/optical/image.ts tests/optical-image.test.ts
git commit -m "Use interior masks for optical measurements"
```

### Task 3: Distinct playback sources

**Files:**
- Modify: `src/playback.ts`
- Test: `tests/playback-options.test.ts`

- [ ] **Step 1: Add a failing source-selection unit test**

Export a pure helper and test it without launching Kodi/mpv:

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { playbackSources } from '../src/playback.js';

describe('playbackSources', () => {
  it('defaults both players to the normal file', () => {
    assert.deepEqual(playbackSources({ file: 'movie.mkv' }), {
      projector: 'movie.mkv', screen: 'movie.mkv',
    });
  });

  it('selects optical calibration files independently', () => {
    assert.deepEqual(playbackSources({
      file: 'fallback.mkv',
      projectorFile: 'projector.mkv',
      screenFile: 'screen.mkv',
    }), { projector: 'projector.mkv', screen: 'screen.mkv' });
  });
});
```

- [ ] **Step 2: Verify failure**

Run: `node --import tsx --test tests/playback-options.test.ts`

Expected: FAIL on missing `playbackSources`.

- [ ] **Step 3: Implement dual-source options**

Add to `PlaybackOptions`:

```ts
projectorFile?: string;
screenFile?: string;
```

Add `playbackSources()`, call `serveFile(sources.projector)`, and give `sources.screen` to mpv. Normal, projector-only, and screen-only modes must retain current behavior when overrides are omitted.

- [ ] **Step 4: Run tests and commit**

Run: `node --import tsx --test tests/playback-options.test.ts && npm run typecheck`

Expected: PASS.

```bash
git add src/playback.ts tests/playback-options.test.ts
git commit -m "Support distinct projector and screen sources"
```

### Task 4: Generate synchronized coded clips

**Files:**
- Modify: `src/optical/clip.ts`
- Test: `tests/optical-clip.test.ts`

- [ ] **Step 1: Write failing timeline and luma tests**

```ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPTICAL_TIMELINE, opticalClipPaths, PROJECTOR_LUMA, SCREEN_LUMA,
} from '../src/optical/clip.js';

describe('coded optical clips', () => {
  it('uses stable distinct v5 paths', () => {
    const p = opticalClipPaths();
    assert.match(p.projector, /optical-projector-v5\.mkv$/);
    assert.match(p.screen, /optical-screen-v5\.mkv$/);
    assert.notEqual(p.projector, p.screen);
  });

  it('keeps source timelines aligned', () => {
    assert.ok(OPTICAL_TIMELINE.characterizeProjector.end <= OPTICAL_TIMELINE.characterizeScreen.start);
    assert.ok(OPTICAL_TIMELINE.characterizeScreen.end <= OPTICAL_TIMELINE.timing.start);
    assert.equal(OPTICAL_TIMELINE.timing.end - OPTICAL_TIMELINE.timing.start,
      OPTICAL_TIMELINE.check.end - OPTICAL_TIMELINE.check.start);
  });

  it('limits projector stimulus below screen stimulus', () => {
    assert.deepEqual(PROJECTOR_LUMA, { low: 51, high: 153 });
    assert.deepEqual(SCREEN_LUMA, { low: 51, high: 217 });
  });
});
```

- [ ] **Step 2: Verify failure**

Run: `node --import tsx --test tests/optical-clip.test.ts`

Expected: FAIL on missing v5 exports.

- [ ] **Step 3: Define the shared timeline and paths**

Replace the single path API with:

```ts
export const PROJECTOR_LUMA = { low: 51, high: 153 } as const;
export const SCREEN_LUMA = { low: 51, high: 217 } as const;
export const OPTICAL_TIMELINE = {
  black: { start: 0, end: 2 },
  projectorCard: { start: 2, end: 6 },
  projectorFlash: { start: 6, end: 8.5 },
  screenCard: { start: 8.5, end: 12.5 },
  screenFlash: { start: 12.5, end: 15 },
  characterizeProjector: { start: 15, end: 21 },
  characterizeScreen: { start: 21, end: 27 },
  timing: { start: 27, end: 49 },
  check: { start: 49, end: 71 },
} as const;
```

Keep a temporary `CLIP` alias only if needed to preserve callers while Tasks 4–5 are in progress.

- [ ] **Step 4: Implement two-clip ffmpeg generation**

Create `ensureOpticalClips(onProgress?)` returning:

```ts
interface OpticalClips {
  projector: string;
  screen: string;
}
```

Generate reusable PPM stills for black, neutral baseline, red card, and green card. Generate each output's characterization/timing section as a temporary all-intra MKV by streaming uniform `gray` rawvideo frames into ffmpeg:

- card/flash sections retain existing behavior;
- projector characterization alternates projector low/high while screen stays neutral;
- screen characterization alternates screen low/high while projector stays neutral;
- timing/check append each output's own 127-chip code;
- interpolate each code transition with a two-frame raised-cosine ramp so the emitted signal is band-limited enough for 24 fps playback and 30 fps capture;
- each manifest has exactly the same total duration;
- transcode with `libx264`, `-g 1`, `-pix_fmt yuv420p`, and `24000/1001`.

Concatenate the card/flash source and generated signal MKV without changing the common PTS layout. Build to temporary `.partial.mkv` paths and rename only after both encodes succeed. Delete temporary signal files in `finally`.

- [ ] **Step 5: Run clip tests and typecheck**

Run: `node --import tsx --test tests/optical-clip.test.ts && npm run typecheck`

Expected: PASS. Do not generate the real clips in unit tests.

- [ ] **Step 6: Commit clip generation**

```bash
git add src/optical/clip.ts tests/optical-clip.test.ts
git commit -m "Generate source-coded optical calibration clips"
```

### Task 5: Rewrite calibration orchestration

**Files:**
- Modify: `src/optical/framing.ts`
- Modify: `src/optical/run.ts`
- Create: `tests/optical-run.test.ts`

- [ ] **Step 1: Extract and test capture analysis**

Before player orchestration, export a pure `analyzeOpticalCaptures()` wrapper from `run.ts` or, preferably, `analysis.ts`. Test:

```ts
it('returns a positive offset when the AirPlay screen arrives later', () => {
  const result = analyzeOpticalCaptures(fixtureWithDelays({
    projectorMs: 120, screenMs: 410, spill: 4,
  }));
  assert.ok(Math.abs(result.offsetMs - 290) < 12);
});

it('residual check reports remaining error after applying offset', () => {
  const result = analyzeResidualCapture(fixtureWithDelays({
    projectorMs: 120, screenMs: 135, spill: 3,
  }));
  assert.ok(Math.abs(result.residualMs - 15) < 12);
});
```

Define `fixtureWithDelays()` in the test as a thin wrapper around the seeded synthetic capture helper from Task 1. It must produce characterization captures, timing observations, references, and a check capture at 30 fps, so these tests invoke exactly the production analysis boundary rather than duplicating its arithmetic.

- [ ] **Step 2: Run and verify failure**

Run: `node --import tsx --test tests/optical-run.test.ts`

Expected: FAIL on missing capture-analysis exports.

- [ ] **Step 3: Implement new phases and result**

Replace triangle phases with:

```ts
export type OpticalPhase =
  | 'label-master' | 'label-slave'
  | 'characterize-projector' | 'characterize-screen'
  | 'lock' | 'measure' | 'apply' | 'check';

export interface OpticalResult {
  offsetMs: number;
  residualMs: number;
  projectorR: number;
  screenR: number;
  condition: number;
  spillRatio: number;
  logPath: string;
}
```

- [ ] **Step 4: Characterize leakage**

After label confirmation:

1. erode each mask by `max(2, round(min(width, height) * 0.015))`;
2. reject an interior area below 0.25% of the camera frame;
3. seek both players to `characterizeProjector.start`, play, and capture the segment;
4. repeat for `characterizeScreen`;
5. fit both columns of the mixing matrix;
6. run saturation, SNR, and conditioning gates before timing capture.

Progress details must include measured spill and SNR rather than only elapsed time.

- [ ] **Step 5: Measure and verify coded delay**

For the timing segment:

1. start `pb.session.run()` once;
2. set offset to zero and seek both to `timing.start`;
3. wait for clock lock;
4. capture the full timing section;
5. invert the observations and estimate projector/screen code delays;
6. set `offsetMs = screenDelayMs - projectorDelayMs`;
7. apply the offset and call `pb.session.resync()`;
8. seek to `check.start`, capture, and estimate residual;
9. fail if `abs(residualMs) > 80` or either correlation is below the quality threshold.

Write CSV columns:

```text
stage,i,projector_region,screen_region,recovered_projector,recovered_screen
```

- [ ] **Step 6: Update framing card constants**

In `framing.ts`, seek Kodi to `OPTICAL_TIMELINE.projectorCard` and mpv to `OPTICAL_TIMELINE.screenCard`. Remove the unused slave-name argument from `confirmCameraFraming()` and update both callers.

- [ ] **Step 7: Run orchestration tests**

Run: `node --import tsx --test tests/optical-run.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 8: Commit orchestration**

```bash
git add src/optical/framing.ts src/optical/run.ts tests/optical-run.test.ts
git commit -m "Calibrate displays with spill-compensated codes"
```

### Task 6: Wire UI and CLI

**Files:**
- Modify: `src/app.ts`
- Modify: `src/cli.ts`

- [ ] **Step 1: Use dual clips in both entry points**

Replace `ensureOpticalClip()` with `ensureOpticalClips()`. Start playback with:

```ts
const clips = await ensureOpticalClips(onProgress);
const pb = await startPlayback({
  file: clips.projector,
  projectorFile: clips.projector,
  screenFile: clips.screen,
  // existing Kodi, screen, offset, and progress options
});
```

- [ ] **Step 2: Replace progress steps**

Use:

```ts
[
  { id: 'clip', label: 'Coded optical clips' },
  { id: 'players', label: 'Open on both screens' },
  { id: 'camera', label: 'Frame both screens' },
  { id: 'label-master', label: 'Label projector' },
  { id: 'label-slave', label: 'Label second screen' },
  { id: 'characterize-projector', label: 'Measure projector spill' },
  { id: 'characterize-screen', label: 'Measure screen signal' },
  { id: 'lock', label: 'Lock playback clocks' },
  { id: 'measure', label: 'Measure coded delay' },
  { id: 'apply', label: 'Apply offset' },
  { id: 'check', label: 'Verify residual' },
]
```

- [ ] **Step 3: Replace saved-result output**

Report offset, residual, both correlation values, matrix condition, spill ratio, trace path, and config path. Remove `stage10Ms`, `residual1Ms`, `checkMs`, `r10`, and `r1`.

- [ ] **Step 4: Typecheck and manually inspect CLI help**

Run: `npm run typecheck && npm run duet -- optical --help`

Expected: typecheck PASS and optical command initializes/help output without stale triangle-stage wording.

- [ ] **Step 5: Commit wiring**

```bash
git add src/app.ts src/cli.ts
git commit -m "Expose resilient camera calibration flow"
```

### Task 7: Documentation and full verification

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`

- [ ] **Step 1: Document the new behavior**

Update calibration documentation to state:

- framing uses red/green cards;
- timing uses distinct grayscale codes, not color;
- projector stimulus is capped;
- source mixing compensates for projector spill;
- failure messages report saturation, SNR, or inseparable optical paths;
- By eye remains the fallback.

- [ ] **Step 2: Run complete automated verification**

Run:

```bash
npm run typecheck
npm test
```

Expected: all checks PASS.

- [ ] **Step 3: Generate clips locally**

Run the clip generator through `duet optical` or a focused temporary invocation. Verify both files exist under the duet data directory, are non-empty, and have equal duration using:

```bash
ffprobe -v error -show_entries format=duration -of default=nw=1 <projector-clip>
ffprobe -v error -show_entries format=duration -of default=nw=1 <screen-clip>
```

Expected: equal duration within one video frame.

- [ ] **Step 4: Hardware smoke test**

With Kodi foregrounded, Screen Mirroring connected, and both displays in the built-in camera frame:

1. run `duet`;
2. choose **Sync playback devices → Mac camera**;
3. confirm red projector and green screen cards;
4. verify spill and screen characterization complete;
5. verify coded measurement returns a nonzero correlation for each source;
6. verify the applied offset leaves an absolute residual below 80 ms;
7. confirm Screen Mirroring remains connected.

If hardware verification fails, retain the generated CSV and exact diagnostic; do not weaken quality thresholds without inspecting those traces.

- [ ] **Step 5: Commit documentation**

```bash
git add README.md docs/ARCHITECTURE.md
git commit -m "Document spill-resistant optical calibration"
```

- [ ] **Step 6: Final diff and status review**

Run:

```bash
git status --short
git diff --check
git log --oneline -8
```

Expected: no whitespace errors; only intentional pre-existing user changes remain uncommitted.
