import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseClock, parseSeek } from './time.js';

describe('parseClock', () => {
  it('accepts plain seconds', () => {
    assert.equal(parseClock('90'), 90);
    assert.equal(parseClock('0'), 0);
    assert.equal(parseClock('  42  '), 42);
  });

  it('accepts m:ss and h:mm:ss', () => {
    assert.equal(parseClock('1:30'), 90);
    assert.equal(parseClock('0:05'), 5);
    assert.equal(parseClock('1:02:03'), 3723);
    assert.equal(parseClock('2:00:00'), 7200);
  });

  it('keeps the sign on relative offsets', () => {
    assert.equal(parseClock('+15'), 15);
    assert.equal(parseClock('-15'), -15);
    assert.equal(parseClock('-1:30'), -90);
  });

  it('accepts fractional seconds', () => {
    assert.equal(parseClock('1:30.5'), 90.5);
  });

  it('rejects garbage', () => {
    for (const bad of ['', 'abc', '1:', ':30', '1:2:3:4', '1:-2', '1e3', '--5']) {
      assert.throws(() => parseClock(bad), /Invalid time/, `expected "${bad}" to throw`);
    }
  });

  it('rejects out-of-range minutes and seconds', () => {
    assert.throws(() => parseClock('1:99'), /below 60/);
    assert.throws(() => parseClock('1:60'), /below 60/);
  });
});

describe('parseSeek', () => {
  it('uses absolute values as-is', () => {
    assert.equal(parseSeek('90', 200, 300), 90);
    assert.equal(parseSeek('1:30', 200, 300), 90);
  });

  it('applies relative offsets to the current position', () => {
    assert.equal(parseSeek('+15', 100, 300), 115);
    assert.equal(parseSeek('-15', 100, 300), 85);
    assert.equal(parseSeek('-1:30', 100, 300), 10);
  });

  it('clamps relative seeks at zero', () => {
    assert.equal(parseSeek('-999', 10, 300), 0);
  });

  it('resolves percentages against the duration', () => {
    assert.equal(parseSeek('50%', 10, 300), 150);
    assert.equal(parseSeek('0%', 10, 300), 0);
    assert.equal(parseSeek('100%', 10, 300), 300);
  });

  it('clamps percentages into range', () => {
    assert.equal(parseSeek('150%', 0, 300), 300);
    assert.equal(parseSeek('-20%', 0, 300), 0);
  });

  it('needs a duration for percentages', () => {
    assert.throws(() => parseSeek('50%', 0, null), /percentage/);
  });

  it('rejects invalid percentages', () => {
    assert.throws(() => parseSeek('abc%', 0, 300), /Invalid percentage/);
  });
});
