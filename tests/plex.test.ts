import { describe, it, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, unlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { getRemoteServers, searchMovies, getCachedMovies } from '../src/plex/library.js';
import { filterMovies } from '../src/plex/cache.js';
import { orderedUris } from '../src/plex/connect.js';

describe('plex library', () => {
  beforeEach(() => mock.restoreAll());

  it('getRemoteServers includes owned and shared servers', async () => {
    mock.method(globalThis, 'fetch', async () => ({
      ok: true,
      json: async () => ([
        {
          name: 'unraid-01', provides: 'server', clientIdentifier: 'abc', accessToken: 'tok2',
          connections: [{ uri: 'http://192.168.1.10:32400', local: true }], owned: false,
        },
        {
          name: 'my-mac', provides: 'server', clientIdentifier: 'def', accessToken: 'tok3',
          connections: [{ uri: 'http://localhost:32400', local: true }], owned: true,
        },
      ]),
    }));
    const servers = await getRemoteServers('tok', 'client');
    assert.equal(servers.length, 2);
    assert.equal(servers[0]!.name, 'unraid-01');
    assert.equal(servers[0]!.uris[0], 'http://192.168.1.10:32400');
  });

  it('searchMovies maps metadata', async () => {
    let call = 0;
    mock.method(globalThis, 'fetch', async () => {
      call++;
      if (call === 1) {
        return {
          ok: true,
          json: async () => ({
            MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie' }] },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          MediaContainer: {
            Metadata: [{
              title: 'Apollo 11', year: 2019, ratingKey: '99',
              Media: [{
                videoResolution: '4k', bitrate: 50000,
                Part: [{ key: '/library/parts/99/file.mkv', file: '/movies/Apollo.mkv', size: 6000000000 }],
              }],
            }],
          },
        }),
      };
    });
    const results = await searchMovies('http://192.168.1.10:32400', 'tok2', 'Apollo');
    assert.equal(results.length, 1);
    assert.equal(results[0]!.title, 'Apollo 11');
    assert.equal(results[0]!.media[0]!.videoResolution, '4k');
  });

  it('getCachedMovies writes and reuses cache', async () => {
    const cachePath = join(mkdtempSync(join(tmpdir(), 'sauna-plex-')), 'cache.json');
    let call = 0;
    mock.method(globalThis, 'fetch', async () => {
      call++;
      if (call === 1) {
        return {
          ok: true,
          json: async () => ({
            MediaContainer: { Directory: [{ key: '1', title: 'Movies', type: 'movie' }] },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          MediaContainer: {
            Metadata: [{
              title: 'Apollo 11', year: 2019, ratingKey: '99',
              Media: [{ Part: [{ key: '/library/parts/99/file.mkv', file: '/movies/Apollo.mkv', size: 6000000000 }] }],
            }],
          },
        }),
      };
    });

    const first = await getCachedMovies(['http://192.168.1.10:32400'], 'tok2', {
      cachePath,
      cacheKey: 'unraid-01',
      query: '',
    });
    assert.equal(first.length, 1);
    assert.equal(call, 2);

    mock.restoreAll();
    mock.method(globalThis, 'fetch', async () => {
      throw new Error('should not fetch');
    });

    const second = await getCachedMovies(['http://192.168.1.10:32400'], 'tok2', {
      cachePath,
      cacheKey: 'unraid-01',
      query: 'apollo',
    });
    assert.equal(second.length, 1);
    assert.ok(readFileSync(cachePath, 'utf8').includes('Apollo 11'));
    unlinkSync(cachePath);
  });
});

describe('plex cache helpers', () => {
  it('filterMovies matches title and year', () => {
    const movies = [
      { title: 'Dune', year: 2021, ratingKey: '1', media: [] },
      { title: 'Apollo 11', year: 2019, ratingKey: '2', media: [] },
    ];
    assert.equal(filterMovies(movies, 'dune').length, 1);
    assert.equal(filterMovies(movies, '2019').length, 1);
  });

  it('orderedUris prefers local LAN addresses', () => {
    const uris = orderedUris([
      { uri: 'https://1-2-3-4.abc123.plex.direct:32400', local: true, port: 32400, address: '1-2-3-4.abc123.plex.direct' },
    ]);
    assert.ok(uris.some((u) => u.startsWith('http://1.2.3.4:')));
  });
});

describe('plex pin auth', () => {
  beforeEach(() => mock.restoreAll());

  it('authAppUrl encodes client and code', async () => {
    const { authAppUrl } = await import('../src/plex/pin-auth.js');
    const url = authAppUrl('client-abc', 'pin-code-123');
    assert.ok(url.includes('clientID=client-abc'));
    assert.ok(url.includes('code=pin-code-123'));
    assert.ok(url.startsWith('https://app.plex.tv/auth#'));
  });

  it('createPin returns id and code', async () => {
    mock.method(globalThis, 'fetch', async () => ({
      ok: true,
      json: async () => ({ id: 99, code: 'abc123' }),
    }));
    const { createPin } = await import('../src/plex/pin-auth.js');
    const pin = await createPin('client-id');
    assert.equal(pin.id, 99);
    assert.equal(pin.code, 'abc123');
  });
});
