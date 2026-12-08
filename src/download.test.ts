import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeTarget,
  targetFromSearch,
  targetKey,
  type DownloadTarget,
} from './download.js';
import type { SearchResult } from './tui/search.js';

const base = {
  title: 'Kind Of Blue',
  byline: 'Miles Davis • Album • 1959',
  meta: '1959',
  downloaded: false,
  library: false,
  score: 0,
};

function row(over: Partial<SearchResult>): SearchResult {
  return { ...base, kind: 'album', ...over };
}

test('search rows resolve to the right download target', () => {
  assert.deepEqual(
    targetFromSearch(
      row({ kind: 'song', title: 'So What', byline: 'Miles Davis', videoId: 'v1' }),
    ),
    { kind: 'song', videoId: 'v1', title: 'So What', artist: 'Miles Davis' },
  );

  assert.deepEqual(targetFromSearch(row({ browseId: 'MPREb_1' })), {
    kind: 'album',
    browseId: 'MPREb_1',
    playlistId: undefined,
    title: 'Kind Of Blue',
    artist: 'Miles Davis',
  });

  assert.deepEqual(
    targetFromSearch(row({ kind: 'playlist', playlistId: 'PL1', byline: 'Someone' })),
    { kind: 'playlist', playlistId: 'PL1', title: 'Kind Of Blue', artist: 'Someone' },
  );
});

test('a track inside an expanded album wins over its parent row', () => {
  const target = targetFromSearch(
    row({ browseId: 'MPREb_1' }),
    { title: 'Blue in Green', artist: 'Miles Davis', videoId: 'v2' },
  );
  assert.deepEqual(target, {
    kind: 'song',
    videoId: 'v2',
    title: 'Blue in Green',
    artist: 'Miles Davis',
  });
});

test('rows without an id have no download target', () => {
  assert.equal(targetFromSearch(row({ kind: 'song', videoId: undefined })), null);
  assert.equal(targetFromSearch(row({ browseId: undefined, playlistId: undefined })), null);
  assert.equal(targetFromSearch(row({ kind: 'playlist', playlistId: undefined })), null);
});

test('target keys are stable and kind-scoped', () => {
  const song: DownloadTarget = { kind: 'song', videoId: 'v1' };
  const album: DownloadTarget = { kind: 'album', playlistId: 'OLAK5uy_1' };
  const byBrowse: DownloadTarget = { kind: 'album', browseId: 'MPREb_1' };
  const playlist: DownloadTarget = { kind: 'playlist', playlistId: 'PL1' };
  assert.equal(targetKey(song), 'song:v1');
  assert.equal(targetKey(album), 'album:OLAK5uy_1');
  assert.equal(targetKey(byBrowse), 'album:MPREb_1');
  assert.equal(targetKey(playlist), 'playlist:PL1');
});

test('download descriptions stay readable', () => {
  assert.equal(describeTarget({ kind: 'song', videoId: 'v1', title: 'So What' }), 'song “So What”');
  assert.equal(describeTarget({ kind: 'playlist', playlistId: 'PL1' }), 'playlist PL1');
  assert.equal(describeTarget({ kind: 'album', browseId: 'MPREb_1' }), 'album MPREb_1');
});
