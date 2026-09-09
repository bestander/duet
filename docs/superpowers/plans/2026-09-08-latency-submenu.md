# Latency Submenu Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Group sync and network tools under `Test latency`, and add a 60-second looping timer check that uses the saved offset and active drift correction without saving.

**Architecture:** Cached role-specific 60s timer clips play through the existing dual-screen session. A rewind helper seeks both players to zero near clip end. Menu copy lives in one module so labels are unit-tested.

**Tech Stack:** TypeScript, Node test runner, ffmpeg, Kodi JSON-RPC, mpv IPC.

---

## File structure

- `src/optical/clip.ts` — 60s running-timer clip paths and generation.
- `src/latency.ts` — menu labels, rewind policy, offset application helper.
- `src/app.ts` — main menu and `Verify playback drift` flow.
- `README.md` — document the submenu.
- `tests/optical-clip.test.ts` — timer clip paths and frame contents.
- `tests/latency.test.ts` — menu labels, rewind, no-save offset helper.

### Task 1: 60-second running-timer clips

**Files:**
- Modify: `src/optical/clip.ts`
- Test: `tests/optical-clip.test.ts`

- [ ] **Step 1: Write failing tests**

```typescript
it('uses stable 60-second drift-timer clip paths', () => {
  const paths = driftTimerClipPaths();
  assert.match(paths.projector, /optical-timer-projector-v1\.mkv$/);
  assert.match(paths.screen, /optical-timer-screen-v1\.mkv$/);
});

it('renders a running timer with no FREEZE hold', () => {
  assert.equal(DRIFT_TIMER_SECONDS, 60);
  assert.notDeepEqual(driftTimerFrame('projector', 0), driftTimerFrame('screen', 0));
  assert.notDeepEqual(driftTimerFrame('projector', 0), driftTimerFrame('projector', 1));
  assert.deepEqual(
    driftTimerFrame('projector', driftTimerFrameCount() - 1),
    renderTimerFrame('projector', /* last frame seconds */, /* last frame number */, 'running'),
  );
});
```

- [ ] **Step 2: Run tests and confirm failure**

```bash
node --import tsx --test tests/optical-clip.test.ts
```

- [ ] **Step 3: Implement clip helpers**

Add `DRIFT_TIMER_SECONDS = 60`, `driftTimerClipPaths()`, `driftTimerFrame(role, localFrame)` using `renderTimerFrame(..., 'running')` with `frameNumber = localFrame` and `seconds = localFrame / FPS_NUMBER`. Build via the same raw RGB + ffmpeg path as validation clips. `ensureDriftTimerClips()` returns both paths, generating if missing.

- [ ] **Step 4: Re-run clip tests**

```bash
node --import tsx --test tests/optical-clip.test.ts
```

- [ ] **Step 5: Commit**

```bash
git commit -m "feat: generate looping drift-timer clips"
```

### Task 2: Rewind policy and menu copy

**Files:**
- Create: `src/latency.ts`
- Test: `tests/latency.test.ts`

- [ ] **Step 1: Write failing tests**

```typescript
it('rewinds one second before clip end', () => {
  assert.equal(shouldRewindTimer(58.9, 60), false);
  assert.equal(shouldRewindTimer(59.0, 60), true);
  assert.equal(shouldRewindTimer(NaN, 60), false);
});

it('applies a stored offset without writing config', () => {
  const applied = driftCheckOffset({ offsets: { 'Apple TV': -60 } }, 'Apple TV');
  assert.equal(applied.offsetMs, -60);
  assert.equal(applied.calibrated, true);
});

it('uses Test latency submenu labels', () => {
  assert.match(LATENCY_MENU.title, /Test latency/);
  assert.match(LATENCY_MENU.sync, /Sync playback devices/);
  assert.match(LATENCY_MENU.drift, /Verify playback drift/);
  assert.match(LATENCY_MENU.network, /Test network/);
});
```

- [ ] **Step 2: Run tests and confirm failure**

```bash
node --import tsx --test tests/latency.test.ts
```

- [ ] **Step 3: Implement**

```typescript
export const LATENCY_MENU = {
  title: 'Test latency',
  sync: 'Sync playback devices',
  drift: 'Verify playback drift',
  network: 'Test network',
  back: 'Back',
} as const;

export function shouldRewindTimer(masterPos: number, durationSec: number): boolean {
  if (!Number.isFinite(masterPos) || !Number.isFinite(durationSec) || durationSec <= 1) {
    return false;
  }
  return masterPos >= durationSec - 1;
}

export function driftCheckOffset(
  c: Pick<Config, 'offsets'>,
  displayName: string,
): { offsetMs: number; calibrated: boolean } {
  const stored = c.offsets[displayName];
  return stored === undefined
    ? { offsetMs: 0, calibrated: false }
    : { offsetMs: stored, calibrated: true };
}
```

- [ ] **Step 4: Re-run tests and commit**

```bash
git commit -m "feat: add latency menu copy and rewind policy"
```

### Task 3: Wire the menu and drift check

**Files:**
- Modify: `src/app.ts`

- [ ] **Step 1: Replace main-menu items**

Use `LATENCY_MENU.title` instead of separate Sync / Network entries.

- [ ] **Step 2: Add `testLatency` submenu**

Dispatch to `syncDevices`, `verifyPlaybackDrift`, `testNetwork`, or return.

- [ ] **Step 3: Implement `verifyPlaybackDrift`**

Call `deviceGate`. Generate clips with `ensureDriftTimerClips`. Start playback with `projectorFile`/`screenFile`, `offsetMs` from `driftCheckOffset`. Use `playbackScreen` with a rewind hook: when `shouldRewindTimer(session.summary.masterPos, session.durationSec)` is true, `seekBoth(0)` then `playBoth()`. Subtitle must say matching timers mean the current offset is holding, the rewind is not drift, and quit does not save. Do not call `cfgStore.save`.

- [ ] **Step 4: Typecheck and test**

```bash
npm test
npm run typecheck
```

- [ ] **Step 5: Commit**

```bash
git commit -m "feat: add Test latency menu and drift check"
```

### Task 4: Document

**Files:**
- Modify: `README.md`

- [ ] **Step 1: Describe Test latency**

Document the three submenu items and that Verify playback drift loops 60-second timers with the saved offset and does not save.

- [ ] **Step 2: Commit**

```bash
git commit -m "docs: describe Test latency submenu"
```
