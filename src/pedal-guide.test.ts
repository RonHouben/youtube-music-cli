import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PEDAL_H, PEDAL_W, STEPS, drawPedal, suggestedMap, summarise, type StepResult } from './pedal-guide.js';

const report = (t: number, chord: string, keys: number[]) => ({ t, id: 1, bytes: [], mods: 0, keys, chord });

test('summarise counts repeats and how long keys stayed down', () => {
  const result: StepResult = {
    step: 'forward.hold',
    title: 'Hold FORWARD',
    skipped: false,
    reports: [report(0, ']', [0x30]), report(500, ']', [0x30]), report(900, ']', [0x30]), report(3100, '', [])],
  };
  assert.deepEqual(summarise(result), { step: 'forward.hold', chords: [']'], presses: 3, downMs: 3100, repeats: 2 });
});

test('suggestedMap uses the first chord of each step and skips duplicates', () => {
  const results: StepResult[] = [
    { step: 'back.tap', title: '', skipped: false, reports: [report(0, '[', [0x2f]), report(80, '', [])] },
    { step: 'back.hold', title: '', skipped: false, reports: [report(0, '[', [0x2f]), report(2000, '', [])] },
    { step: 'play.tap', title: '', skipped: false, reports: [report(0, 'k', [0x0e]), report(80, '', [])] },
    { step: 'mode.check', title: '', skipped: false, reports: [report(0, 'v', [0x19])] },
  ];
  assert.equal(suggestedMap(results), '[=seek_back,k=toggle');
});

test('drawPedal keeps the pedal size and places the switch labels', () => {
  const grid = drawPedal({ play: 'tap' }, { tags: { play: ' TAP ' } });
  assert.equal(grid.length, PEDAL_H + 1);
  assert.ok(grid.every((row) => row.length === PEDAL_W));
  const text = grid.map((row) => row.map((c) => c.ch).join(''));
  assert.ok(text.some((l) => /speed.*loop/.test(l)), 'speed and loop share the back row');
  assert.ok(text.some((l) => /back.*play\/pause.*forward/.test(l)), 'front row order');
  assert.ok(text.some((l) => l.includes(' TAP ')));
});

test('every step lights at least one switch', () => {
  for (const step of STEPS) assert.ok(step.tap || step.hold.length, step.id);
});
