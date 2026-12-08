import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_MAP, DEFAULT_MAP_SHIFT, normaliseChord, parseMap, remapEntries, usageOf } from './hid.js';

test('normaliseChord lower-cases modifiers and keeps key tokens', () => {
  assert.equal(normaliseChord('Ctrl + Shift + ['), 'ctrl+shift+[');
  assert.equal(normaliseChord('CTRL+K'), 'ctrl+k');
});

test('parseMap keeps the defaults and adds overrides', () => {
  const map = parseMap('ctrl+[=next,ctrl+==like', DEFAULT_MAP);
  assert.equal(map['ctrl+['], 'next');
  assert.equal(map['ctrl+='], 'like');
  assert.equal(map['ctrl+k'], 'toggle');
});

test('parseMap splits on the last "=" so the "=" key works as a chord', () => {
  const map = parseMap('ctrl+==next');
  assert.equal(map['ctrl+='], 'next');
});

test('parseMap rejects unknown actions', () => {
  assert.throws(() => parseMap('ctrl+[=explode'), /Unknown action "explode"/);
});

test('parseMap rejects pairs without an action', () => {
  assert.throws(() => parseMap('ctrl+['), /expected chord=action/);
  // A single "=" leaves an empty chord, which can only be a missing action.
  assert.throws(() => parseMap('ctrl+=like'), /expected chord=action/);
});

test('the default map follows the five Vidami switches (tap and hold)', () => {
  // tap: speed, loop, back, play, forward
  assert.deepEqual(
    ['ctrl+`', 'ctrl+;', 'ctrl+[', 'ctrl+k', 'ctrl+]'].map((c) => DEFAULT_MAP[c]),
    ['speed_down', 'loop', 'seek_back', 'toggle', 'seek_forward'],
  );
  // hold: speed, loop, back, play, forward
  assert.deepEqual(
    ['ctrl+.', 'ctrl+/', 'ctrl+p', 'ctrl+\\', 'ctrl+,'] .map((c) => DEFAULT_MAP[c]),
    ['speed_reset', 'repeat_toggle', 'restart', 'play_normal', 'seek_forward_far'],
  );
});

test('the shift preset mirrors the ctrl map', () => {
  const ctrl = Object.values(DEFAULT_MAP).sort();
  const shift = Object.values(DEFAULT_MAP_SHIFT).sort();
  assert.deepEqual(shift, ctrl);
});

test('usageOf maps the key token to a HID usage', () => {
  assert.equal(usageOf('ctrl+['), 0x2f);
  assert.equal(usageOf('ctrl+k'), 0x0e);
  assert.equal(usageOf('cmd+shift+.'), 0x37);
  assert.equal(usageOf('f13'), 0x68);
  assert.equal(usageOf('ctrl+'), null);
});

test('remapEntries silences every pedal key and modifier (no F-keys, no Ctrl left over)', () => {
  const { mappings, skipped } = remapEntries(Object.keys(DEFAULT_MAP));
  assert.deepEqual(skipped, []);
  assert.equal(mappings.length, Object.keys(DEFAULT_MAP).length + 8);
  for (const m of mappings) assert.equal(m.HIDKeyboardModifierMappingDst, 0x700000000);
  assert.ok(mappings.some((m) => m.HIDKeyboardModifierMappingSrc === 0x7000000e0), 'left ctrl');
  // ctrl+[ and shift+[ share a key: one mapping, not two.
  assert.equal(remapEntries(['ctrl+[', 'shift+[']).mappings.length, 1 + 8);
});
