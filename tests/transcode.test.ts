import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_TRANSCODE,
  needsTranscode,
  transcodeOutputPath,
  transcodeSettings,
  type MediaInfo,
} from '../src/transcode.js';

describe('transcode', () => {
  const cfg = transcodeSettings();

  it('detects 4K as needing transcode', () => {
    const info: MediaInfo = { path: '/x.mkv', width: 3840, height: 2160 };
    assert.equal(needsTranscode(info, cfg), true);
  });

  it('allows 1080p under bitrate cap', () => {
    const info: MediaInfo = { path: '/x.mkv', width: 1920, height: 1080, videoBitrateBps: 8_000_000 };
    assert.equal(needsTranscode(info, cfg), false);
  });

  it('flags high-bitrate 1080p', () => {
    const info: MediaInfo = { path: '/x.mkv', width: 1920, height: 1080, videoBitrateBps: 20_000_000 };
    assert.equal(needsTranscode(info, cfg), true);
  });

  it('builds sidecar path', () => {
    assert.equal(
      transcodeOutputPath('/movies/Foo Bluray-2160p.mkv', DEFAULT_TRANSCODE.suffix),
      '/movies/Foo Bluray-2160p.1080p.mkv',
    );
  });

  it('respects disabled config', () => {
    const off = transcodeSettings({ disabled: true });
    const info: MediaInfo = { path: '/x.mkv', width: 3840, height: 2160 };
    assert.equal(needsTranscode(info, off), false);
  });
});
