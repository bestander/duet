# Optical Freeze Validation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace pause-command-based final calibration evidence with an encoded freeze transition that users can verify frame by frame in a phone recording.

**Architecture:** Both v8 optical clips share a six-second moving timer followed by a four-second repeated hold frame. Duet starts phone and camera validation before playback, captures running/transition/hold evidence, and pauses players only after the encoded hold is visible.

**Tech Stack:** TypeScript, Node.js test runner, ffmpeg raw RGB/Matroska generation, Kodi JSON-RPC, mpv IPC.

---

## File structure

- `src/optical/bitmap.ts`: render running and `FREEZE` timer frames.
- `src/optical/clip.ts`: define the encoded freeze boundary, clamp hold-frame content, and invalidate v7 clips.
- `src/optical/camera.ts`: select contact-sheet samples across running, transition, and hold phases.
- `src/optical/validation.ts`: centralize phone-recording instructions and save-choice labels.
- `src/cli.ts`: prompt the user to begin phone recording before validation playback.
- `src/app.ts`: present the same pre-playback instructions and freeze-based decision labels.
- `tests/optical-bitmap.test.ts`: verify freeze rendering.
- `tests/optical-clip.test.ts`: verify frame-grid freeze behavior and v8 paths.
- `tests/optical-camera.test.ts`: verify contact-sheet timing selection.
- `tests/optical-validation.test.ts`: verify shared instructions and labels.
- `README.md`: document phone-recorded freeze validation.
- `docs/ARCHITECTURE.md`: document why encoded freeze replaces simultaneous pause.

### Task 1: Render an explicit freeze state

**Files:**
- Modify: `src/optical/bitmap.ts:1-117`
- Test: `tests/optical-bitmap.test.ts`

- [ ] **Step 1: Write the failing freeze-rendering test**

Add `renderTimerFrame` coverage:

```typescript
it('renders a distinct FREEZE state without changing role identity', () => {
  const running = renderTimerFrame('projector', 77, 1846, 'running');
  const frozen = renderTimerFrame('projector', 77, 1846, 'freeze');
  const screenFrozen = renderTimerFrame('screen', 77, 1846, 'freeze');

  assert.notDeepEqual(frozen, running);
  assert.notDeepEqual(screenFrozen, frozen);
  assert.deepEqual(
    renderTimerFrame('projector', 77, 1846, 'freeze'),
    frozen,
  );
});
```

- [ ] **Step 2: Run the focused test and verify failure**

Run:

```bash
node --import tsx --test tests/optical-bitmap.test.ts
```

Expected: FAIL because `renderTimerFrame` does not accept or render a freeze state.

- [ ] **Step 3: Add the missing glyph and freeze-state argument**

Add `Z` to `GLYPH`:

```typescript
Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
```

Change the signature and render `FREEZE` above the timestamp:

```typescript
export type TimerState = 'running' | 'freeze';

export function renderTimerFrame(
  role: 'projector' | 'screen',
  seconds: number,
  frameNumber: number,
  state: TimerState = 'running',
): Uint8Array {
  const w = TIMER_WIDTH;
  const h = TIMER_HEIGHT;
  const rgb = new Uint8Array(w * h * 3);
  const bg: [number, number, number] =
    role === 'projector' ? [35, 12, 16] : [10, 35, 20];
  for (let i = 0; i < w * h; i++) {
    rgb[i * 3] = bg[0];
    rgb[i * 3 + 1] = bg[1];
    rgb[i * 3 + 2] = bg[2];
  }
  const roleText = role === 'projector' ? 'PROJECTOR' : 'AIRPLAY';
  const timestamp = formatTimerTimestamp(seconds);
  const frameText = `FRAME ${frameNumber}`;
  blit(rgb, w, roleText, Math.floor((w - textWidth(roleText, 2)) / 2), 12, 2, [255, 255, 255]);
  if (state === 'freeze') {
    const freezeText = 'FREEZE';
    blit(
      rgb,
      w,
      freezeText,
      Math.floor((w - textWidth(freezeText, 3)) / 2),
      43,
      3,
      [255, 220, 40],
    );
  }
  blit(rgb, w, timestamp, Math.floor((w - textWidth(timestamp, 4)) / 2), 68, 4, [255, 255, 255]);
  blit(rgb, w, frameText, Math.floor((w - textWidth(frameText, 3)) / 2), 130, 3, [255, 255, 255]);
  return rgb;
}
```

Use these fixed y positions for both states so the timestamp and frame number do
not jump during the transition.

- [ ] **Step 4: Run the bitmap tests**

Run:

```bash
node --import tsx --test tests/optical-bitmap.test.ts
```

Expected: all bitmap tests PASS.

- [ ] **Step 5: Commit the renderer**

```bash
git add src/optical/bitmap.ts tests/optical-bitmap.test.ts
git commit -m "feat: render optical freeze marker"
```

### Task 2: Encode a frame-grid freeze into v8 clips

**Files:**
- Modify: `src/optical/clip.ts:35-300`
- Test: `tests/optical-clip.test.ts`

- [ ] **Step 1: Write failing timeline, hold, and cache tests**

Replace the v7 path assertion and add hold behavior:

```typescript
it('uses stable distinct v8 paths', () => {
  const paths = opticalClipPaths();
  assert.match(paths.projector, /optical-projector-v8\.mkv$/);
  assert.match(paths.screen, /optical-screen-v8\.mkv$/);
  assert.notEqual(paths.projector, paths.screen);
});

it('runs for six seconds then repeats one encoded freeze frame', () => {
  assert.equal(VALIDATION_RUNNING_SECONDS, 6);
  const boundary = validationFreezeLocalFrame();
  assert.equal(boundary, Math.round(6 * (24000 / 1001)));

  assert.notDeepEqual(
    validationFrame('projector', boundary - 1),
    validationFrame('projector', boundary),
  );
  assert.deepEqual(
    validationFrame('projector', boundary),
    validationFrame('projector', boundary + 80),
  );
  assert.deepEqual(
    validationFrameTiming(boundary),
    validationFrameTiming(boundary + 80),
  );
});
```

- [ ] **Step 2: Run clip tests and verify failure**

Run:

```bash
node --import tsx --test tests/optical-clip.test.ts
```

Expected: FAIL on v7 paths and missing freeze exports.

- [ ] **Step 3: Define and apply the freeze boundary**

Add:

```typescript
export const VALIDATION_RUNNING_SECONDS = 6;

export function validationFreezeLocalFrame(): number {
  return Math.round(VALIDATION_RUNNING_SECONDS * FPS_NUMBER);
}
```

Clamp displayed timing while preserving the ten-second encoded segment:

```typescript
export function validationFrameTiming(
  localFrame: number,
): { frameNumber: number; seconds: number } {
  const requested = Math.max(0, Math.floor(localFrame));
  const frame = Math.min(requested, validationFreezeLocalFrame());
  const introFrames = Math.round(
    OPTICAL_TIMELINE.characterizeProjector.start * FPS_NUMBER,
  );
  const signalFrames = Math.round(
    (OPTICAL_TIMELINE.check.end - OPTICAL_TIMELINE.characterizeProjector.start) *
      FPS_NUMBER,
  );
  const frameNumber = introFrames + signalFrames + frame;
  return { frameNumber, seconds: frameNumber / FPS_NUMBER };
}

export function validationFrame(role: OpticalRole, localFrame: number): Uint8Array {
  const { frameNumber, seconds } = validationFrameTiming(localFrame);
  const state = localFrame >= validationFreezeLocalFrame() ? 'freeze' : 'running';
  return renderTimerFrame(role, seconds, frameNumber, state);
}
```

Change clip paths to:

```typescript
projector: resolveDataPath('optical-projector-v8.mkv'),
screen: resolveDataPath('optical-screen-v8.mkv'),
```

- [ ] **Step 4: Run clip and bitmap tests**

Run:

```bash
node --import tsx --test tests/optical-clip.test.ts tests/optical-bitmap.test.ts
```

Expected: all tests PASS.

- [ ] **Step 5: Generate and inspect v8 clips**

Run:

```bash
npm run duet -- optical --selftest
node --import tsx --input-type=module -e \
  "import { ensureOpticalClips } from './src/optical/clip.ts'; console.log(await ensureOpticalClips(console.log))"
ffmpeg -v error -ss 77 -t 4 \
  -i ~/.config/duet/optical-projector-v8.mkv -f framemd5 -
ffmpeg -v error -ss 77 -t 4 \
  -i ~/.config/duet/optical-screen-v8.mkv -f framemd5 -
```

Expected: clip generation succeeds, and every decoded frame hash from 77–81
seconds is identical within each role-specific clip.

- [ ] **Step 6: Commit clip generation**

```bash
git add src/optical/clip.ts tests/optical-clip.test.ts
git commit -m "feat: encode deterministic optical freeze"
```

### Task 3: Capture running, transition, and hold evidence

**Files:**
- Modify: `src/optical/camera.ts:99-116`
- Test: `tests/optical-camera.test.ts`

- [ ] **Step 1: Write a failing sample-index test**

Import `contactSheetSampleIndices` and add:

```typescript
it('samples running, transition, and hold portions of validation', () => {
  assert.deepEqual(contactSheetSampleIndices(300), [150, 194, 254]);
});
```

These indices correspond to approximately 5.0, 6.5, and 8.5 seconds in a
ten-second, 30 fps capture.

- [ ] **Step 2: Run the camera test and verify failure**

Run:

```bash
node --import tsx --test tests/optical-camera.test.ts
```

Expected: FAIL because `contactSheetSampleIndices` is not exported.

- [ ] **Step 3: Implement deterministic sample selection**

Add:

```typescript
export function contactSheetSampleIndices(frameCount: number): [number, number, number] {
  const last = Math.max(0, frameCount - 1);
  return [0.5, 0.65, 0.85].map(
    (fraction) => Math.round(last * fraction),
  ) as [number, number, number];
}
```

Capture the full validation segment and use the helper:

```typescript
const frames = await captureGray(cameraIndex, 10, undefined, undefined, onStarted);
const selected = contactSheetSampleIndices(frames.length).map(
  (index) => frames[index]!,
);
```

- [ ] **Step 4: Run camera tests**

Run:

```bash
node --import tsx --test tests/optical-camera.test.ts
```

Expected: all camera tests PASS.

- [ ] **Step 5: Commit evidence capture**

```bash
git add src/optical/camera.ts tests/optical-camera.test.ts
git commit -m "feat: capture optical freeze transition"
```

### Task 4: Add phone-recording guidance and decision labels

**Files:**
- Modify: `src/optical/validation.ts`
- Modify: `src/cli.ts:480-520`
- Modify: `src/app.ts:890-950`
- Test: `tests/optical-validation.test.ts`

- [ ] **Step 1: Write failing shared-copy tests**

Add imports and assertions:

```typescript
import {
  PHONE_VALIDATION_INSTRUCTIONS,
  VALIDATION_LABELS,
} from '../src/optical/validation.js';

it('requires recording the encoded freeze transition', () => {
  const instructions = PHONE_VALIDATION_INSTRUCTIONS.join(' ');
  assert.match(instructions, /60 fps or slow motion/i);
  assert.match(instructions, /same phone frame/i);
  assert.match(instructions, /eventually.*not enough/i);
  assert.match(VALIDATION_LABELS.match, /Freeze transition matches/i);
  assert.match(VALIDATION_LABELS.reject, /does not match/i);
});
```

- [ ] **Step 2: Run validation tests and verify failure**

Run:

```bash
node --import tsx --test tests/optical-validation.test.ts
```

Expected: FAIL because the shared copy constants do not exist.

- [ ] **Step 3: Add centralized instructions and labels**

Add to `src/optical/validation.ts`:

```typescript
export const PHONE_VALIDATION_INSTRUCTIONS = [
  'Record both displays together with your phone.',
  'Use 60 fps or slow motion if available.',
  'Keep recording until both displays show FREEZE.',
  'Scrub frame by frame: both displays must enter FREEZE in the same phone frame.',
  'Both eventually showing the same frozen value is not enough.',
] as const;

export const VALIDATION_LABELS = {
  match: 'Freeze transition matches within one phone frame — save',
  reject: 'Freeze transition does not match — do not save',
  override: 'Save anyway',
} as const;
```

- [ ] **Step 4: Show instructions before validation playback**

In the CLI, print `PHONE_VALIDATION_INSTRUCTIONS` and wait for Enter before
calling `captureTimerValidation`:

```typescript
console.log('\nPhone recording check:');
for (const line of PHONE_VALIDATION_INSTRUCTIONS) console.log(`  ${line}`);
const ready = readline.createInterface({ input: process.stdin, output: process.stdout });
try {
  await ready.question('  Start recording, then press Enter: ');
} finally {
  ready.close();
}
console.log('Capturing the running-to-FREEZE transition ...');
```

In the application flow, call the existing `pause` UI with the same instruction
lines before `prog.go('timer', ...)`. Update the progress detail to
`capturing running-to-FREEZE transition`.

- [ ] **Step 5: Replace decision labels and footer text**

Use `VALIDATION_LABELS` in both CLI and app. The footer must say:

```typescript
`Preview: ${imagePath} · verify the transition in your phone recording; final frozen equality alone is not enough`
```

Keep `TimerValidationChoice` values unchanged so save/reject behavior remains
compatible.

- [ ] **Step 6: Run focused tests and typecheck**

Run:

```bash
node --import tsx --test tests/optical-validation.test.ts tests/optical-run.test.ts
npm run typecheck
```

Expected: tests PASS and TypeScript reports no errors.

- [ ] **Step 7: Commit the interaction changes**

```bash
git add src/optical/validation.ts src/cli.ts src/app.ts tests/optical-validation.test.ts
git commit -m "feat: guide phone freeze validation"
```

### Task 5: Document and verify the complete flow

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`

- [ ] **Step 1: Update user documentation**

Replace the timer-snapshot validation description with:

```markdown
4. Start a 60 fps or slow-motion phone recording with both displays visible.
5. The validation timers run, then both clips enter an encoded `FREEZE` frame.
6. Scrub the phone recording frame by frame. Save only if both displays enter
   `FREEZE` in the same phone frame and show the same source frame number.
```

State explicitly that matching final frozen values alone is insufficient.

- [ ] **Step 2: Update architecture documentation**

Document that the freeze is encoded into both clips and that Kodi/mpv pause
commands occur only after capture. Explain that this removes JSON-RPC versus IPC
pause jitter from validation.

- [ ] **Step 3: Run full automated verification**

Run:

```bash
npm test
npm run typecheck
```

Expected: all tests PASS and TypeScript reports no errors.

- [ ] **Step 4: Perform the hardware smoke test**

Run:

```bash
duet optical --camera 0 --screen 1
```

Do not run Kodi discovery. Record both displays in one 60 fps or slow-motion
phone video. Verify:

1. timers visibly run before the freeze;
2. both displays enter `FREEZE` in the same phone frame;
3. both show the same source frame number;
4. pause cleanup does not change the frozen values;
5. choosing reject leaves the previously saved offset unchanged.

- [ ] **Step 5: Commit documentation**

```bash
git add README.md docs/ARCHITECTURE.md
git commit -m "docs: explain phone freeze validation"
```

- [ ] **Step 6: Review the branch**

Run:

```bash
git status --short
git log --oneline --max-count=6
```

Expected: only pre-existing unrelated workspace changes remain; the freeze
validation work is represented by focused commits.
