import test from 'node:test';
import assert from 'node:assert/strict';
import { editInput, insertText, scrollStart } from './tui/input.js';

test('typing and deleting happen at the cursor', () => {
  let v = { text: 'mles davis', cursor: 1 };
  v = insertText(v, 'i');
  assert.deepEqual(v, { text: 'miles davis', cursor: 2 });
  v = editInput({ text: 'milles', cursor: 3 }, 'backspace');
  assert.deepEqual(v, { text: 'miles', cursor: 2 });
  v = editInput({ text: 'milles', cursor: 2 }, 'delete');
  assert.deepEqual(v, { text: 'miles', cursor: 2 });
  assert.deepEqual(editInput({ text: 'ab', cursor: 0 }, 'backspace'), { text: 'ab', cursor: 0 });
  assert.deepEqual(editInput({ text: 'ab', cursor: 2 }, 'delete'), { text: 'ab', cursor: 2 });
});

test('the cursor moves by letter, word and line and stays in range', () => {
  const text = 'kind of  blue';
  assert.equal(editInput({ text, cursor: 0 }, 'left').cursor, 0);
  assert.equal(editInput({ text, cursor: 13 }, 'right').cursor, 13);
  assert.equal(editInput({ text, cursor: 5 }, 'home').cursor, 0);
  assert.equal(editInput({ text, cursor: 5 }, 'end').cursor, 13);
  assert.equal(editInput({ text, cursor: 13 }, 'wordLeft').cursor, 9);
  assert.equal(editInput({ text, cursor: 9 }, 'wordLeft').cursor, 5);
  assert.equal(editInput({ text, cursor: 0 }, 'wordRight').cursor, 4);
  assert.equal(editInput({ text, cursor: 7 }, 'wordRight').cursor, 13);
});

test('word delete and clear', () => {
  assert.deepEqual(editInput({ text: 'so what @miles', cursor: 14 }, 'deleteWord'), {
    text: 'so what ',
    cursor: 8,
  });
  assert.deepEqual(editInput({ text: 'abc', cursor: 1 }, 'clear'), { text: '', cursor: 0 });
});

test('emoji and accents move as one step', () => {
  const v = editInput({ text: 'João💾', cursor: 5 }, 'backspace');
  assert.deepEqual(v, { text: 'João', cursor: 4 });
});

test('scrollStart keeps the cursor visible', () => {
  const chars = [...'abcdefghij'];
  const width = (s: string) => [...s].length;
  assert.equal(scrollStart(chars, 3, 20, width), 0);
  // Cursor at the end needs a column for itself: 10 letters + 1 in 6 columns.
  assert.equal(scrollStart(chars, 10, 6, width), 5);
  // Moving back to the start shows the start again.
  assert.equal(scrollStart(chars, 0, 6, width), 0);
});
