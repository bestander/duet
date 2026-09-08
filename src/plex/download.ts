import { createWriteStream, existsSync, statSync, unlinkSync, renameSync } from 'node:fs';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DownloadProgress } from './types.js';

export function downloadPathFor(
  downloadDir: string,
  ratingKey: string,
  filename: string,
): string {
  const safe = filename.replace(/[^\w.\-() ]+/g, '_');
  return join(downloadDir, `${ratingKey}-${safe}`);
}

export function isDownloadComplete(path: string, expectedSize: number): boolean {
  if (!existsSync(path)) return false;
  if (expectedSize <= 0) return true;
  try {
    return statSync(path).size === expectedSize;
  } catch {
    return false;
  }
}

export async function downloadFile(opts: {
  url: string;
  savePath: string;
  onProgress?: (p: DownloadProgress) => void;
}): Promise<void> {
  const { url, savePath, onProgress } = opts;
  mkdirSync(dirname(savePath), { recursive: true });
  const partPath = `${savePath}.part`;
  if (existsSync(partPath)) unlinkSync(partPath);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  if (!res.body) throw new Error('Download failed: empty body');

  const total = Number(res.headers.get('content-length') ?? 0);
  const file = createWriteStream(partPath);
  let downloaded = 0;

  try {
    for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
      file.write(chunk);
      downloaded += chunk.length;
      if (total > 0) {
        onProgress?.({
          downloaded,
          total,
          percent: (downloaded / total) * 100,
          downloadedMb: downloaded / 1024 / 1024,
          totalMb: total / 1024 / 1024,
        });
      }
    }
    await new Promise<void>((resolve, reject) => {
      file.end(() => resolve());
      file.on('error', reject);
    });
    if (existsSync(savePath)) unlinkSync(savePath);
    renameSync(partPath, savePath);
  } catch (err) {
    file.destroy();
    if (existsSync(partPath)) unlinkSync(partPath);
    throw err;
  }
}
