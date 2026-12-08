import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countKeys,
  diffDownloads,
  filterDownloadKeys,
  planSync,
  type DownloadDiff,
  type DownloadKeys,
} from './sync.js';
import { chromeUserDataDir } from './chrome-cookies.js';

const keys = (tracks: string[], albums: string[] = []): DownloadKeys => ({ tracks, albums });

function diff(chrome: DownloadKeys, player: DownloadKeys): DownloadDiff {
  return {
    chrome,
    player,
    chromeOnly: {
      tracks: chrome.tracks.filter((id) => !player.tracks.includes(id)),
      albums: chrome.albums.filter((id) => !player.albums.includes(id)),
    },
    playerOnly: {
      tracks: player.tracks.filter((id) => !chrome.tracks.includes(id)),
      albums: player.albums.filter((id) => !chrome.albums.includes(id)),
    },
    upToDate: false,
  };
}

test('the download diff reports both directions', () => {
  const d = diff(keys(['a', 'b'], ['A']), keys(['b', 'c'], ['B']));
  assert.deepEqual(d.chromeOnly, keys(['a'], ['A']));
  assert.deepEqual(d.playerOnly, keys(['c'], ['B']));
  assert.equal(countKeys(d.chromeOnly), 2);
  assert.equal(countKeys(d.playerOnly), 2);
});

test('an equal store has nothing to move', () => {
  const d = diff(keys(['a'], ['A']), keys(['a'], ['A']));
  d.upToDate = countKeys(d.chromeOnly) === 0 && countKeys(d.playerOnly) === 0;
  assert.deepEqual(d.chromeOnly, keys([]));
  assert.deepEqual(d.playerOnly, keys([]));
  assert.equal(d.upToDate, true);
});

test('a pull is allowed when only Chrome has new downloads', () => {
  const d = diff(keys(['a']), keys([]));
  assert.equal(planSync(d), 'pull');
  assert.equal(planSync(d, { chromeRunning: true }), 'pull');
});

test('player-only downloads block a pull and can be pushed first', () => {
  const d = diff(keys([]), keys(['a']));
  assert.equal(planSync(d, { allowPush: false }), 'pending');
  assert.equal(planSync(d, { chromeRunning: true }), 'pending');
  assert.equal(planSync(d, { allowPush: true, chromeRunning: false }), 'push-then-pull');
});

test('both directions push before pulling', () => {
  const d = diff(keys(['a']), keys(['b']));
  assert.equal(planSync(d, { allowPush: true, chromeRunning: false }), 'push-then-pull');
  assert.equal(planSync(d, { allowPush: true, chromeRunning: true }), 'pending');
  assert.equal(planSync(d, { allowPush: false }), 'pending');
});

test('force and pull-only override the safe policy', () => {
  const both = diff(keys(['a']), keys(['b']));
  assert.equal(planSync(both, { force: true }), 'pull');
  assert.equal(planSync(both, { pullOnly: true }), 'pending');
  assert.equal(planSync(diff(keys(['a']), keys([])), { pullOnly: true }), 'pull');
  assert.equal(planSync(diff(keys([]), keys(['b'])), { force: true }), 'up-to-date');
});

test('an empty diff is up to date', () => {
  assert.equal(planSync(diff(keys([]), keys([]))), 'up-to-date');
});

test('a single push can be narrowed to one key', () => {
  const all = keys(['s1', 's2'], ['a1', 'p1']);
  assert.deepEqual(filterDownloadKeys(all, 'song:s2'), keys(['s2']));
  assert.deepEqual(filterDownloadKeys(all, 'album:a1'), keys([], ['a1']));
  assert.deepEqual(filterDownloadKeys(all, 'playlist:p1'), keys([], ['p1']));
  assert.deepEqual(filterDownloadKeys(all, 'track:s1'), keys(['s1']));
  assert.deepEqual(filterDownloadKeys(all, 'nonsense'), all);
  assert.deepEqual(filterDownloadKeys(all), all);
});

test('Chrome profile directories map to their user-data-dir', () => {
  assert.equal(chromeUserDataDir('/x/Google/Chrome/Default'), '/x/Google/Chrome');
  assert.equal(chromeUserDataDir('/x/Google/Chrome/Profile 1'), '/x/Google/Chrome');
  assert.equal(chromeUserDataDir('/x/ytm/headless'), '/x/ytm/headless');
});

// diffDownloads starts browsers; keep it out of the unit suite's hot path but
// make sure the export is wired for the CLI.
test('diffDownloads is exported', () => {
  assert.equal(typeof diffDownloads, 'function');
});
