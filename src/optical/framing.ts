import type { BothPlayback } from '../playback.js';
import { sleep } from '../clock.js';
import { CLIP } from './clip.js';
import { captureCameraSnapshot } from './camera.js';

export type FramingChoice = 'ok' | 'refresh' | 'cancel';

/** Pause on black, snapshot the camera, and ask the user to confirm framing. */
export async function confirmCameraFraming(
  pb: BothPlayback,
  cameraIndex: number,
  slaveName: string,
  prompt: (imagePath: string) => Promise<FramingChoice>,
): Promise<boolean> {
  const t = (CLIP.black.start + CLIP.black.end) / 2;
  await pb.session.seekBoth(t);
  await pb.session.pauseBoth();
  await Promise.all([
    pb.kodi.osd('PROJECTOR — frame this screen in the camera', 120000),
    pb.mpv.osd(`${slaveName.toUpperCase()} — frame this screen in the camera`, 120000),
  ]);
  await sleep(0.5);

  for (;;) {
    const imagePath = await captureCameraSnapshot(cameraIndex);
    const choice = await prompt(imagePath);
    if (choice === 'ok') return true;
    if (choice === 'cancel') return false;
  }
}
