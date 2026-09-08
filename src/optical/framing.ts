import type { BothPlayback } from '../playback.js';
import { sleep } from '../clock.js';
import { OPTICAL_TIMELINE } from './clip.js';
import { captureCameraSnapshot } from './camera.js';

export type FramingChoice = 'ok' | 'refresh' | 'cancel';

/** Pause on the red/green cards, snapshot the camera, and ask the user to confirm framing. */
export async function confirmCameraFraming(
  pb: BothPlayback,
  cameraIndex: number,
  prompt: (imagePath: string) => Promise<FramingChoice>,
): Promise<boolean> {
  await Promise.all([
    pb.kodi.seek(
      (OPTICAL_TIMELINE.projectorCard.start + OPTICAL_TIMELINE.projectorCard.end) / 2,
    ),
    pb.mpv.seek(
      (OPTICAL_TIMELINE.screenCard.start + OPTICAL_TIMELINE.screenCard.end) / 2,
    ),
  ]);
  await Promise.all([pb.kodi.pause(), pb.mpv.pause()]);
  await sleep(0.9);

  for (;;) {
    const imagePath = await captureCameraSnapshot(cameraIndex);
    const choice = await prompt(imagePath);
    if (choice === 'ok') return true;
    if (choice === 'cancel') return false;
  }
}
