import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSearchDetail } from './tui/details.js';
import { infoKeyAction, infoTarget } from './tui/app.js';
import { wrapText } from './tui/term.js';

test('i follows the queue selection, not the player', () => {
  const items = [
    { videoId: 'now', title: 'Now', byline: 'A • X', current: true },
    { videoId: 'next', title: 'Next', byline: 'B • Y', current: false },
  ];
  const target = infoTarget(items, 1, { videoId: 'now', title: 'Now', byline: 'A • X' });
  assert.equal(target?.queued, true);
  assert.equal(target?.videoId, 'next');
  assert.equal(target?.title, 'Next');
});

test('with the playing row selected, i describes the player', () => {
  const target = infoTarget(
    [{ videoId: 'now', title: 'Now', byline: 'A', current: true }],
    0,
    { videoId: 'now', title: 'Now', byline: 'A' },
  );
  assert.equal(target?.queued, false);
  assert.equal(target?.videoId, 'now');
});

test('a queued row without a video id still wins over the player', () => {
  const items = [
    { videoId: 'now', title: 'Now', byline: 'A', current: true },
    { videoId: null, title: 'Local', byline: 'B', current: false },
  ];
  const target = infoTarget(items, 1, { videoId: 'now', title: 'Now', byline: 'A' });
  assert.equal(target?.queued, true);
  assert.equal(target?.title, 'Local');
  assert.equal(target?.videoId, undefined);
});

test('an empty queue falls back to the player, and nothing playing yields null', () => {
  assert.equal(infoTarget([], 0, { videoId: 'x', title: 'X', byline: null })?.videoId, 'x');
  assert.equal(infoTarget([], 0, null), null);
});

test('the info card closes with escape or i', () => {
  assert.equal(infoKeyAction('escape'), 'close');
  assert.equal(infoKeyAction('esc'), 'close');
  assert.equal(infoKeyAction('i'), 'close');
  assert.equal(infoKeyAction('q'), 'quit');
});

test('the info card scrolls with j/k and arrows', () => {
  assert.equal(infoKeyAction('j'), 'down');
  assert.equal(infoKeyAction('down'), 'down');
  assert.equal(infoKeyAction('k'), 'up');
  assert.equal(infoKeyAction('up'), 'up');
  assert.equal(infoKeyAction('x'), null);
});

test('a song detail panel explains itself instead of staying blank', async () => {
  const detail = await loadSearchDetail(
    {
      kind: 'song',
      title: 'So What',
      byline: 'Miles Davis',
      meta: '9:22',
      album: 'Kind of Blue',
      videoId: 'offline-test-not-cached',
    } as never,
    { cacheOnly: true },
  );
  assert.deepEqual(detail.heading, ['Miles Davis · 9:22 · Kind of Blue']);
  assert.deepEqual(detail.tracks, []);
  assert.ok(detail.lines?.length);
  assert.equal(detail.lines?.[0].tone, 'note');
});

test('wrapText keeps every line inside the width', () => {
  const lines = wrapText('the quick brown fox jumps over the lazy dog', 12);
  assert.ok(lines.length > 1);
  for (const line of lines) assert.ok(line.length <= 12, line);
  assert.deepEqual(wrapText('short', 20), ['short']);
});
