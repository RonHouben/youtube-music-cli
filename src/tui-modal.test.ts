import test from 'node:test';
import assert from 'node:assert/strict';
import { Canvas, modalRect } from './tui/canvas.js';

test('modalRect centres a box of about 70% with a margin', () => {
  assert.deepEqual(modalRect(120, 40), { x: 18, y: 6, w: 84, h: 28 });
  // Small screens grow toward the minimum size but keep a one-cell margin.
  const small = modalRect(50, 12);
  assert.equal(small.w, 48);
  assert.equal(small.h, 10);
  assert.equal(small.x, 1);
  assert.equal(small.y, 1);
});

test('dim darkens colours without touching shared styles', () => {
  const canvas = new Canvas(3, 1);
  const shared = { fg: '#ffffff', bg: '#808080', bold: true };
  canvas.set(0, 0, 'a', shared);
  canvas.set(1, 0, 'b', shared);
  canvas.set(2, 0, 'c');
  canvas.dim(0.5);
  assert.deepEqual(shared, { fg: '#ffffff', bg: '#808080', bold: true });
  assert.equal(canvas.cells[0].style?.fg, '#808080');
  assert.equal(canvas.cells[0].style?.bg, '#404040');
  assert.equal(canvas.cells[0].style?.bold, false);
  assert.equal(canvas.cells[2].style?.dim, true);
});

test('clip blanks wide glyphs cut by a box edge', () => {
  const canvas = new Canvas(6, 1);
  canvas.set(0, 0, '💾');
  canvas.set(3, 0, '💾');
  canvas.clip(1, 0, 3, 1);
  assert.equal(canvas.cells[0].ch, ' ');
  assert.equal(canvas.cells[4].ch, ' ');
});
