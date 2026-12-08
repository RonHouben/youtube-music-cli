import test from 'node:test';
import assert from 'node:assert/strict';
import {
  catalogResults,
  localResults,
  mergeAndRank,
  normText,
  scoreMatch,
  type SearchResult,
} from './tui/search.js';
import type { OfflineReport } from './offline.js';

const downloads: OfflineReport = {
  albums: [
    { id: 'OLAK5uy_kindofblue', title: 'Kind Of Blue', artist: 'Miles Davis' },
    { id: 'PLmixjazz', title: 'Late Night Jazz', artist: 'Various' },
  ],
  tracks: [
    { id: 'vid-blue', title: 'So What', artist: 'Miles Davis' },
    { id: 'vid-pink', title: 'Pink Moon', artist: 'Nick Drake' },
  ],
  counts: { albums: 2, tracks: 2 },
  named: true,
  source: 'player',
  databases: [],
};

test('normText folds case and punctuation', () => {
  assert.equal(normText("  Chet Baker's  Sings! "), 'chet baker s sings');
});

test('scoreMatch ranks exact over prefix, word start, substring and artist', () => {
  const exact = scoreMatch('blue', 'Blue', 'Joni Mitchell');
  const prefix = scoreMatch('blue', 'Blue Train', 'John Coltrane');
  const word = scoreMatch('moon', 'Pink Moon', 'Nick Drake');
  const substring = scoreMatch('moon', 'Honeymoon', 'Laufey');
  const artist = scoreMatch('blue', 'Kind Of Blue', 'Blue Note All-Stars');

  assert.ok(exact > prefix, 'exact beats prefix');
  assert.ok(prefix > word, 'word start beats mid-title');
  assert.ok(word > substring, 'word match beats raw substring');
  assert.ok(substring > 0);
  assert.equal(scoreMatch('zzz', 'Kind Of Blue', 'Miles Davis'), 0);
  assert.ok(artist > 0, 'artist matches count');
});

test('scoreMatch combines tokens across title and artist in any order', () => {
  const forward = scoreMatch('miles blue', 'Kind Of Blue', 'Miles Davis');
  const reverse = scoreMatch('blue miles', 'Kind Of Blue', 'Miles Davis');
  assert.ok(forward > 0);
  assert.equal(forward, reverse);
  assert.equal(scoreMatch('miles trumpet', 'Kind Of Blue', 'Miles Davis'), 0);
});

test('scoreMatch tolerates small typos per token', () => {
  assert.ok(scoreMatch('mils davs', 'Kind Of Blue', 'Miles Davis') > 0);
  assert.ok(scoreMatch('miels davsi', 'Kind Of Blue', 'Miles Davis') > 0);
  assert.ok(scoreMatch('kind of blu', 'Kind Of Blue', 'Miles Davis') > 0);
  assert.equal(scoreMatch('mils davs trumpet', 'Kind Of Blue', 'Miles Davis'), 0);
  assert.equal(scoreMatch('zzzz', 'Kind Of Blue', 'Miles Davis'), 0);
});

test('scoreMatch matches metadata such as a year', () => {
  assert.ok(scoreMatch('miles 1959', 'Kind Of Blue', 'Miles Davis', '1959') > 0);
  assert.equal(scoreMatch('miles 1960', 'Kind Of Blue', 'Miles Davis', '1959'), 0);
});

test('mergeAndRank keeps rows where every query token matches', () => {
  const rows: SearchResult[] = [
    { kind: 'album', title: 'Kind Of Blue', byline: 'Miles Davis', meta: '1959', downloaded: false, library: false, score: 0 },
    { kind: 'album', title: 'Blue', byline: 'Joni Mitchell', meta: '', downloaded: false, library: false, score: 0 },
  ];
  assert.deepEqual(
    mergeAndRank(rows, 'miles blue').map((r) => r.title),
    ['Kind Of Blue'],
  );
  assert.deepEqual(
    mergeAndRank(rows, 'mils blu').map((r) => r.title),
    ['Kind Of Blue'],
  );
});

test('catalogResults maps songs, albums and playlists', () => {
  const rows = catalogResults(
    [{ title: 'So What', artist: 'Miles Davis', videoId: 'vid-blue', duration: '9:22' }],
    [{ title: 'Kind Of Blue', artist: 'Miles Davis', year: '1959', browseId: 'MPREb1' }],
    [{ title: 'Late Night Jazz', playlistId: 'PLmixjazz', subtitle: 'Various' }],
  );
  assert.deepEqual(
    rows.map((r) => r.kind),
    ['song', 'album', 'playlist'],
  );
  assert.equal(rows[0].videoId, 'vid-blue');
  assert.equal(rows[1].browseId, 'MPREb1');
  assert.equal(rows[2].playlistId, 'PLmixjazz');
});

test('localResults searches downloads and the library, and honours the offline gate', () => {
  const sources = {
    downloads,
    albums: [
      { title: 'Blue Train', artist: 'John Coltrane', browseId: 'MPREb-blue-train' },
      { title: 'Pink Moon', artist: 'Nick Drake', browseId: 'MPREb-pink' },
    ],
    playlists: [{ title: 'Late Night Jazz', playlistId: 'PLmixjazz', subtitle: 'Various' }],
  };

  const all = localResults(sources, 'blue');
  assert.ok(all.some((r) => r.title === 'Kind Of Blue' && r.downloaded));
  assert.ok(all.some((r) => r.title === 'Blue Train' && r.library));

  const offline = localResults(sources, 'blue', true);
  assert.ok(offline.every((r) => r.downloaded));
  assert.ok(!offline.some((r) => r.library));
  assert.ok(offline.some((r) => r.title === 'Kind Of Blue'));
  assert.ok(!offline.some((r) => r.title === 'Blue Train'));
});

test('downloaded releases are classified as albums or playlists', () => {
  const rows = localResults({ downloads }, 'late night');
  assert.equal(rows[0].kind, 'playlist');
  assert.equal(localResults({ downloads }, 'kind of')[0].kind, 'album');
});

test('mergeAndRank de-duplicates a catalog song and its download by video id', () => {
  const catalog = catalogResults([
    { title: 'So What', artist: 'Miles Davis', videoId: 'vid-blue', duration: '9:22' },
  ]);
  const local = localResults({ downloads }, 'so what');
  const rows = mergeAndRank([...catalog, ...local], 'so what');

  assert.equal(rows.length, 1);
  assert.equal(rows[0].downloaded, true);
  assert.equal(rows[0].videoId, 'vid-blue');
});

test('mergeAndRank merges an album across library and downloads and keeps the playlist id', () => {
  const catalog = catalogResults(
    [],
    [{ title: 'Kind Of Blue', artist: 'Miles Davis', year: '1959', browseId: 'MPREb1' }],
  );
  const local = localResults({ downloads }, 'kind of blue');
  const rows = mergeAndRank([...catalog, ...local], 'kind of blue');

  assert.equal(rows.length, 1);
  assert.equal(rows[0].browseId, 'MPREb1');
  assert.equal(rows[0].playlistId, 'OLAK5uy_kindofblue');
  assert.equal(rows[0].downloaded, true);
  assert.equal(rows[0].meta, '1959');
});

test('mergeAndRank orders exact titles first and drops non-matches', () => {
  const rows: SearchResult[] = [
    { kind: 'album', title: 'Kind Of Blue', byline: 'Miles Davis', meta: '', downloaded: false, library: false, score: 0 },
    { kind: 'album', title: 'Blue', byline: 'Joni Mitchell', meta: '', downloaded: false, library: false, score: 0 },
    { kind: 'song', title: 'Blue in Green', byline: 'Miles Davis', meta: '', downloaded: false, library: false, score: 0 },
    { kind: 'song', title: 'Red', byline: 'King Crimson', meta: '', downloaded: false, library: false, score: 0 },
  ];
  assert.deepEqual(
    mergeAndRank(rows, 'blue').map((r) => r.title),
    ['Blue', 'Blue in Green', 'Kind Of Blue'],
  );
  assert.deepEqual(mergeAndRank(rows, '   '), []);
});
