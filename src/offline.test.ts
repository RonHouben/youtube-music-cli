import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndex, decodePlaylistKey, normTitle, parseEntityKeys, parseMediaKeys, reportJson } from './offline.js';

test('playlist IDs are recovered from entity keys', () => {
  assert.equal(
    decodePlaylistKey('EilPTEFLNXV5X201OXgtaEJGc0M3ODlsMV9xV3dGWHdIM2dqbnR3eV9DQSD4ASgB'),
    'OLAK5uy_m59x-hBFsC789l1_qWwFXwH3gjntwy_CA',
  );
  // A track entity key has no playlist id.
  assert.equal(decodePlaylistKey('Egs0LWFpU25uZ2hRayAcKAE%3D'), null);
});

test('entity keys yield unique album ids and ignore track keys', () => {
  const keys = [
    'EilPTEFLNXV5X201OXgtaEJGc0M3ODlsMV9xV3dGWHdIM2dqbnR3eV9DQSD4ASgB',
    'Egs0LWFpU25uZ2hRayAcKAE%3D',
    'Egs0MUNFZFZyQ2lzUSAcKAE%3D',
  ];
  assert.deepEqual(parseEntityKeys(keys), ['OLAK5uy_m59x-hBFsC789l1_qWwFXwH3gjntwy_CA']);
});

test('media index keys collapse to unique video IDs', () => {
  assert.deepEqual(parseMediaKeys(['a|a', 'a|v', 'b|a', 'weird', 'c|v']), ['a', 'b']);
});

test('structured report keeps a stable shape with null metadata', () => {
  const json = reportJson({
    albums: [{ id: 'OLAK5uy_x' }],
    tracks: [{ id: 'vid123', title: 'A Tune', artist: 'An Artist' }],
    counts: { albums: 1, tracks: 1 },
    named: false,
    source: 'chrome-profile',
    databases: ['yt-player-local-media:X||'],
  });
  assert.deepEqual(json, {
    source: 'chrome-profile',
    named: false,
    counts: { albums: 1, tracks: 1 },
    albums: [{ id: 'OLAK5uy_x', title: null, artist: null }],
    tracks: [{ id: 'vid123', title: 'A Tune', artist: 'An Artist' }],
    databases: ['yt-player-local-media:X||'],
  });
});

test('offline index keeps track and album ids and normalises album titles', () => {
  const idx = buildIndex({
    albums: [
      { id: 'OLAK5uy_a', title: 'Chet Baker Sings', artist: 'Chet Baker' },
      { id: 'PL123' },
    ],
    tracks: [{ id: 'v1' }, { id: null }, { id: 'v2' }],
    counts: { albums: 2, tracks: 3 },
    named: true,
    source: 'player',
    databases: [],
  });
  assert.deepEqual([...idx.tracks], ['v1', 'v2']);
  assert.deepEqual([...idx.albums], ['OLAK5uy_a', 'PL123']);
  assert.deepEqual([...idx.albumTitles], ['chet baker sings']);
  assert.equal(idx.named, true);
  assert.equal(idx.source, 'player');
  assert.deepEqual(idx.counts, { albums: 2, tracks: 3 });
});

test('album titles compare without case or punctuation', () => {
  assert.equal(normTitle('  Chet Baker Sings! '), 'chet baker sings');
  assert.equal(normTitle('Sgt. Pepper’s'), 'sgt pepper s');
});
