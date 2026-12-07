import test from 'node:test';
import assert from 'node:assert/strict';
import { Canvas } from './tui/canvas.js';
import { Dots } from './tui/braille.js';
import { Visualizer } from './tui/scene.js';
import {
  detectColorMode,
  lerpHex,
  stripAnsi,
  textWidth,
  truncate,
  rgbTo256,
} from './tui/term.js';

test('braille packs dots into the right code points', () => {
  const draw = (fill: (d: Dots) => void) => {
    const d = new Dots(1, 1);
    fill(d);
    const cv = new Canvas(1, 1);
    d.drawTo(cv, 0, 0, {});
    return cv.cells[0].ch.codePointAt(0);
  };

  assert.equal(draw((d) => d.set(0, 0)), 0x2801);
  assert.equal(draw((d) => d.set(1, 0)), 0x2808);
  assert.equal(draw((d) => d.set(1, 3)), 0x2880);
  assert.equal(draw((d) => d.set(0, 3)), 0x2840);
  assert.equal(
    draw((d) => {
      d.set(0, 0);
      d.set(1, 3);
    }),
    0x2881,
  );
});

test('canvas clips text and reserves a column for wide glyphs', () => {
  const cv = new Canvas(10, 1);
  cv.text(0, 0, 'hello world');
  assert.equal(stripAnsi(cv.render(null, 'none').lines[0]), 'hello worl');

  const wide = new Canvas(4, 1);
  wide.text(0, 0, '音a');
  assert.equal(wide.cells[0].ch, '音');
  assert.equal(wide.cells[1].ch, '');
  assert.equal(wide.cells[2].ch, 'a');
});

test('canvas repaints only changed rows', () => {
  const cv = new Canvas(8, 3);
  cv.text(0, 0, 'one');
  const first = cv.render(null, 'none');
  assert.equal(first.lines.length, 3);
  assert.ok(first.data.includes('one'));

  const second = cv.render(first.lines, 'none');
  assert.equal(second.data, '');

  cv.text(0, 1, 'two');
  const third = cv.render(first.lines, 'none');
  assert.ok(third.data.includes('two'));
  assert.ok(!third.data.includes('one'));
});

test('colour downgrade never returns out-of-range indexes', () => {
  assert.equal(detectColorMode({ TERM: 'xterm-256color' }), '256');
  assert.equal(detectColorMode({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }), 'truecolor');
  assert.equal(detectColorMode({ TERM: 'dumb' }), 'none');
  const n = rgbTo256([255, 183, 107]);
  assert.ok(n >= 16 && n <= 255);
  assert.equal(lerpHex('#000000', '#ffffff', 0), '#000000');
  assert.equal(lerpHex('#000000', '#ffffff', 1), '#ffffff');
});

test('text helpers measure and trim by display width', () => {
  assert.equal(textWidth('abc'), 3);
  assert.equal(textWidth('音a'), 3);
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(textWidth(truncate('abcdef', 4)), 4);
  assert.equal(truncate('abc', 3), 'abc');
});

test('visualizer stays finite and paints idle and reactive frames', () => {
  const scene = new Visualizer();
  for (let i = 0; i < 20; i++) scene.update(0.05, null, false);
  assert.equal(scene.bands.energy, 0);

  const idle = new Canvas(40, 12);
  scene.draw(idle, 0, 0, 40, 12);
  const painted = idle.cells.filter((c) => c.ch !== ' ').length;
  assert.ok(painted > 0, 'the record draws even without audio');

  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 220 - i * 2));
  for (let i = 0; i < 30; i++) scene.update(0.05, freq, true);
  for (const v of Object.values(scene.bands)) {
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  }
  assert.ok(scene.bands.energy > 0.1);

  const live = new Canvas(60, 16);
  scene.draw(live, 0, 0, 60, 16);
  const bars = live.cells.filter((c) => c.ch === '█').length;
  assert.ok(bars > 0, 'spectrum bars appear with audio');
});
