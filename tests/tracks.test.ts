import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultTrackIndex,
  describeTrack,
  kodiStreamIndex,
  mpvTrackId,
  parseProbeStreams,
} from '../src/tracks.js';

describe('tracks', () => {
  it('parses ffprobe streams', () => {
    const media = parseProbeStreams([
      { index: 0, codec_type: 'video', codec_name: 'h264' },
      {
        index: 1,
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 6,
        disposition: { default: 1 },
        tags: { language: 'eng', title: 'English 5.1' },
      },
      {
        index: 2,
        codec_type: 'audio',
        codec_name: 'ac3',
        tags: { language: 'rus' },
      },
      {
        index: 3,
        codec_type: 'subtitle',
        codec_name: 'subrip',
        tags: { language: 'eng' },
      },
    ]);
    assert.equal(media.audio.length, 2);
    assert.equal(media.subtitles.length, 1);
    assert.equal(defaultTrackIndex(media.audio), 0);
    assert.match(describeTrack(media.audio[0], 'audio'), /English 5\.1/);
  });

  it('maps mpv track ids from user choice', () => {
    const media = parseProbeStreams([
      { index: 1, codec_type: 'audio', codec_name: 'aac' },
      { index: 2, codec_type: 'audio', codec_name: 'dts' },
      { index: 5, codec_type: 'subtitle', codec_name: 'subrip' },
      { index: 7, codec_type: 'subtitle', codec_name: 'subrip' },
    ]);
    assert.equal(mpvTrackId(media, { audio: 1 }, 'audio'), 2);
    assert.equal(mpvTrackId(media, { subtitle: 1 }, 'subtitle'), 7);
    assert.equal(mpvTrackId(media, { subtitle: null }, 'subtitle'), 'no');
  });

  it('matches kodi streams by language and order', () => {
    const probed = [
      { id: 1, language: 'eng' },
      { id: 2, language: 'rus' },
    ];
    const kodi = [
      { index: 0, language: 'eng', name: 'English' },
      { index: 1, language: 'rus', name: 'Russian' },
    ];
    assert.equal(kodiStreamIndex(probed, 1, kodi), 1);
    assert.equal(kodiStreamIndex(probed, 0, kodi), 0);
  });
});
