# Optical Timer Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a frame-accurate timer and camera contact sheet after optical calibration so users can reject false-positive offsets before saving.

**Architecture:** Append source-specific bitmap timer segments with identical PTS/frame content to v6 optical clips. After automated residual measurement, retain the applied offset, start the validation segment only after camera capture is ready, and produce a three-sample contact sheet. UI and CLI require explicit confirmation before saving.

**Tech Stack:** TypeScript, Node.js, ffmpeg/libx264, AVFoundation, `node:test`

---

### Task 1: Bitmap timer frames

**Files:**
- Modify: `src/optical/bitmap.ts`
- Create: `tests/optical-bitmap.test.ts`

- [ ] Write failing tests for `formatTimerTimestamp()` and `renderTimerFrame()`:

```ts
assert.equal(formatTimerTimestamp(2.125), '00:02.125');
assert.notDeepEqual(
  renderTimerFrame('projector', 2.125, 1751),
  renderTimerFrame('projector', 2.167, 1752),
);
assert.notDeepEqual(
  renderTimerFrame('projector', 2.125, 1751),
  renderTimerFrame('screen', 2.125, 1751),
);
```

- [ ] Run `node --import tsx --test tests/optical-bitmap.test.ts`; expect missing exports.
- [ ] Add glyphs `0–9`, `:`, `.`, `F`, and `Y`. Implement a 320×180 RGB timer frame with role label, `MM:SS.mmm`, and `FRAME n`.
- [ ] Run the focused test and `npm run typecheck`; expect PASS.
- [ ] Commit:

```bash
git add src/optical/bitmap.ts tests/optical-bitmap.test.ts
git commit -m "Render optical validation timer frames"
```

### Task 2: v7 clips with validation segment

**Files:**
- Modify: `src/optical/clip.ts`
- Modify: `tests/optical-clip.test.ts`

- [ ] Update tests first to require `optical-projector-v7.mkv`, `optical-screen-v7.mkv`, and `OPTICAL_TIMELINE.validation = { start: 71, end: 81 }`.
- [ ] Add a test that `validationFrame(role, 0)` gives both roles the same timestamp/frame number while preserving different labels.
- [ ] Run `node --import tsx --test tests/optical-clip.test.ts`; expect v5/path/timeline failures.
- [ ] Generate 320×180 RGB timer frames for 10 seconds at 24000/1001 fps, encode one validation MKV per role, and append it after the existing signal segment.
- [ ] Keep temporary files under the data directory and remove them in `finally`; bump output paths to v6 so stale files cannot be reused.
- [ ] Run focused tests and generate both clips. Verify equal duration with:

```bash
ffprobe -v error -show_entries format=duration -of default=nw=1 <projector-v7>
ffprobe -v error -show_entries format=duration -of default=nw=1 <screen-v7>
```

- [ ] Commit:

```bash
git add src/optical/clip.ts tests/optical-clip.test.ts
git commit -m "Append timer validation to optical clips"
```

### Task 3: Camera contact sheet

**Files:**
- Modify: `src/optical/camera.ts`
- Modify: `tests/optical-camera.test.ts`

- [ ] Write failing tests for `contactSheetPath()` and `writeGrayContactSheet()`. Use three 2×2 fixtures and assert output dimensions are 6×2 and samples occupy the expected columns.
- [ ] Run `node --import tsx --test tests/optical-camera.test.ts`; expect missing exports.
- [ ] Implement `writeGrayContactSheet(frames, width, height, dest)` as PGM assembly plus PNG conversion. Implement `captureCameraContactSheet(cameraIndex, onStarted)` by calling `captureGray()` once for 3 seconds, selecting frames at 25%, 50%, and 75%, and writing the sheet.
- [ ] Reuse existing permission, timeout, and partial-capture handling; `onStarted` must trigger timer playback only after the first camera frame.
- [ ] Run focused tests and typecheck; expect PASS.
- [ ] Commit:

```bash
git add src/optical/camera.ts tests/optical-camera.test.ts
git commit -m "Capture timer validation contact sheet"
```

### Task 4: Calibration validation flow

**Files:**
- Create: `src/optical/validation.ts`
- Create: `tests/optical-validation.test.ts`
- Modify: `src/optical/run.ts`
- Modify: `src/app.ts`
- Modify: `src/cli.ts`

- [ ] Write failing tests:

```ts
assert.equal(shouldSaveValidation('match'), true);
assert.equal(shouldSaveValidation('override'), true);
assert.equal(shouldSaveValidation('reject'), false);
```

- [ ] Run `node --import tsx --test tests/optical-validation.test.ts`; expect missing module.
- [ ] Implement:

```ts
export type TimerValidationChoice = 'match' | 'reject' | 'override';
export const shouldSaveValidation = (choice: TimerValidationChoice): boolean =>
  choice === 'match' || choice === 'override';
```

- [ ] Add `captureTimerValidation(pb, cameraIndex)` to `run.ts`: pause, seek both to `validation.start`, start playback from the camera-ready callback, capture the contact sheet, pause, and return its path.
- [ ] In `app.ts`, open the sheet and show offset/residual plus choices **Timers match within one frame — save**, **Calibration looks wrong — do not save**, and **Save anyway**. Save only when `shouldSaveValidation()` returns true.
- [ ] If contact-sheet capture fails, offer **Retry snapshot**, **Save anyway**, and **Cancel without saving**.
- [ ] Add equivalent terminal prompts to `cli.ts`.
- [ ] Run focused tests and typecheck; expect PASS.
- [ ] Commit:

```bash
git add src/optical/validation.ts tests/optical-validation.test.ts src/optical/run.ts src/app.ts src/cli.ts
git commit -m "Require visual timer validation before saving"
```

### Task 5: Documentation and verification

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`

- [ ] Document that the final timer validates relative, not absolute, latency and is readable to one video frame.
- [ ] Run:

```bash
npm run typecheck
npm test
npm run build
git diff --check
```

- [ ] Perform a code review against `docs/superpowers/specs/2026-09-08-optical-timer-validation-design.md`.
- [ ] Commit documentation:

```bash
git add README.md docs/ARCHITECTURE.md
git commit -m "Document timer validation"
```

- [ ] Hardware smoke test through **Sync playback devices → Mac camera**; verify three timer snapshots appear and rejecting them leaves the previous saved offset unchanged.
