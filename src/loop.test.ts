import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loopBetween, loopPhase, loopScript, markLoop, NO_LOOP } from './loop.js';

test('three taps: start, end (jump back to start), clear', () => {
  const one = markLoop(NO_LOOP, 30, 'vid');
  assert.equal(one.did, 'start');
  assert.equal(loopPhase(one.state), 'armed');
  assert.equal(one.seekTo, null);

  const two = markLoop(one.state, 42.5, 'vid');
  assert.equal(two.did, 'end');
  assert.deepEqual(two.state, { a: 30, b: 42.5, videoId: 'vid' });
  assert.equal(two.seekTo, 30);

  const three = markLoop(two.state, 35, 'vid');
  assert.equal(three.did, 'clear');
  assert.equal(loopPhase(three.state), 'off');
});

test('an end before the start swaps them', () => {
  const res = markLoop({ a: 60, b: null, videoId: 'v' }, 45, 'v');
  assert.deepEqual(res.state, { a: 45, b: 60, videoId: 'v' });
  assert.equal(res.seekTo, 45);
});

test('a second tap right after the first is ignored', () => {
  const armed = { a: 10, b: null, videoId: 'v' };
  assert.equal(markLoop(armed, 10.2, 'v').did, 'ignored');
  assert.deepEqual(markLoop(armed, 10.2, 'v').state, armed);
});

test('a loop from another track starts over', () => {
  const res = markLoop({ a: 10, b: 20, videoId: 'old' }, 5, 'new');
  assert.equal(res.did, 'start');
  assert.deepEqual(res.state, { a: 5, b: null, videoId: 'new' });
});

test('loopBetween orders the times and rejects tiny loops', () => {
  assert.deepEqual(loopBetween(90, 60, 'v'), { a: 60, b: 90, videoId: 'v' });
  assert.throws(() => loopBetween(10, 10.1, 'v'), /at least/);
});

test('loopScript is valid JavaScript and only assigns when given a state', () => {
  assert.doesNotThrow(() => new Function(`return ${loopScript()}`));
  assert.doesNotThrow(() => new Function(`return ${loopScript({ a: 1, b: 2, videoId: 'x' })}`));
  assert.ok(!loopScript().includes('L.a=1'));
  assert.ok(loopScript({ a: 1, b: 2, videoId: 'x' }).includes('L.a=1;L.b=2;L.vid="x"'));
});
