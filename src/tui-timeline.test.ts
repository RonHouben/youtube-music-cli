import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loopBadge, timelineCells, timelinePosition } from './tui/timeline.js';

const row = (cells: { ch: string }[]) => cells.map((c) => c.ch).join('');
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

test('without a loop the timeline is played, head, rest', () => {
  assert.equal(row(timelineCells(11, 50, 100)), '━━━━━◆─────');
});

test('a set loop shows both markers and colours the section around the head', () => {
  // 0..100 s over 11 cells: A=20 s → col 2, B=80 s → col 8, head 50 s → col 5.
  const cells = timelineCells(11, 50, 100, 20, 80);
  assert.equal(row(cells), '━━┃━━◆──┃──');
  assert.deepEqual(
    cells.map((c) => c.kind),
    ['played', 'played', 'markA', 'loopPlayed', 'loopPlayed', 'head', 'loopRest', 'loopRest', 'markB', 'rest', 'rest'],
  );
});

test('with only a start marked, the section runs from A to the playhead', () => {
  const kinds = timelineCells(11, 50, 100, 20, null).map((c) => c.kind);
  assert.deepEqual(kinds.slice(2, 6), ['markA', 'loopPlayed', 'loopPlayed', 'head']);
  assert.ok(!kinds.includes('markB'));
});

test('a loop shorter than one cell still gets two markers', () => {
  const kinds = timelineCells(11, 0, 300, 100, 101).map((c) => c.kind);
  assert.equal(kinds.filter((k) => k === 'markA').length, 1);
  assert.equal(kinds.filter((k) => k === 'markB').length, 1);
});

test('the playhead on a marker becomes a combined cell', () => {
  const atStart = timelineCells(11, 20, 100, 20, 80);
  assert.equal(atStart[2].kind, 'headA');
  assert.equal(atStart[2].ch, '┃', 'same thin bar as a marker');
  assert.equal(atStart.filter((c) => c.kind === 'markA').length, 0);
  assert.equal(timelineCells(11, 80, 100, 20, 80)[8].kind, 'headB');
  // While waiting for the end the head is not on a marker; no false combine.
  assert.equal(timelineCells(11, 50, 100, 20, null)[5].kind, 'head');
});

test('timelinePosition maps mouse columns onto the track', () => {
  assert.equal(timelinePosition(0, 11, 100), 0);
  assert.equal(timelinePosition(5, 11, 100), 50);
  assert.equal(timelinePosition(10, 11, 100), 99.75);
  assert.equal(timelinePosition(99, 11, 100), 99.75);
  assert.equal(timelinePosition(-4, 11, 100), 0);
  assert.equal(timelinePosition(3, 11, 0), 0);
});

test('loopBadge shows the times, with an ellipsis while waiting for the end', () => {
  assert.equal(loopBadge(null, null, clock), null);
  assert.equal(loopBadge(62, null, clock), 'LOOP 1:02→…');
  assert.equal(loopBadge(62, 75, clock), 'LOOP 1:02→1:15');
});
