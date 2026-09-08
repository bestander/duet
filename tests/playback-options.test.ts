import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { playbackSources } from '../src/playback.js';

describe('playbackSources', () => {
  it('defaults both players to the normal file', () => {
    assert.deepEqual(playbackSources({ file: 'movie.mkv' }), {
      projector: 'movie.mkv',
      screen: 'movie.mkv',
    });
  });

  it('selects optical calibration files independently', () => {
    assert.deepEqual(playbackSources({
      file: 'fallback.mkv',
      projectorFile: 'projector.mkv',
      screenFile: 'screen.mkv',
    }), {
      projector: 'projector.mkv',
      screen: 'screen.mkv',
    });
  });
});
