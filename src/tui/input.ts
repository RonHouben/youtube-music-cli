/**
 * A one-line text field with a cursor, for the TUI search box. Positions count
 * code points, so emoji and accented letters move and delete as one step.
 */

export interface LineInput {
  text: string;
  /** Cursor position in code points, 0 … length. */
  cursor: number;
}

export type EditKey =
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'wordLeft'
  | 'wordRight'
  | 'backspace'
  | 'delete'
  | 'deleteWord'
  | 'clear';

const isSpace = (ch: string | undefined) => ch !== undefined && /\s/.test(ch);

/** Start of the word left of `at` (skipping spaces first), like ⌥←. */
function wordStart(chars: string[], at: number): number {
  let i = at;
  while (i > 0 && isSpace(chars[i - 1])) i--;
  while (i > 0 && !isSpace(chars[i - 1])) i--;
  return i;
}

/** End of the word right of `at` (skipping spaces first), like ⌥→. */
function wordEnd(chars: string[], at: number): number {
  let i = at;
  while (i < chars.length && isSpace(chars[i])) i++;
  while (i < chars.length && !isSpace(chars[i])) i++;
  return i;
}

function clampCursor(input: LineInput, chars: string[]): number {
  return Math.max(0, Math.min(chars.length, input.cursor));
}

/** Type `s` at the cursor. */
export function insertText(input: LineInput, s: string): LineInput {
  const chars = [...input.text];
  const at = clampCursor(input, chars);
  const add = [...s];
  chars.splice(at, 0, ...add);
  return { text: chars.join(''), cursor: at + add.length };
}

/** Apply one editing or movement key. */
export function editInput(input: LineInput, key: EditKey): LineInput {
  const chars = [...input.text];
  const at = clampCursor(input, chars);
  const text = input.text;
  switch (key) {
    case 'left':
      return { text, cursor: Math.max(0, at - 1) };
    case 'right':
      return { text, cursor: Math.min(chars.length, at + 1) };
    case 'home':
      return { text, cursor: 0 };
    case 'end':
      return { text, cursor: chars.length };
    case 'wordLeft':
      return { text, cursor: wordStart(chars, at) };
    case 'wordRight':
      return { text, cursor: wordEnd(chars, at) };
    case 'backspace':
      if (at === 0) return { text, cursor: 0 };
      chars.splice(at - 1, 1);
      return { text: chars.join(''), cursor: at - 1 };
    case 'delete':
      if (at >= chars.length) return { text, cursor: at };
      chars.splice(at, 1);
      return { text: chars.join(''), cursor: at };
    case 'deleteWord': {
      const from = wordStart(chars, at);
      chars.splice(from, at - from);
      return { text: chars.join(''), cursor: from };
    }
    case 'clear':
      return { text: '', cursor: 0 };
  }
}

/**
 * First code point to show so the cursor stays visible in `room` columns:
 * keep the start when it all fits, otherwise scroll just far enough.
 */
export function scrollStart(
  chars: string[],
  cursor: number,
  room: number,
  width: (s: string) => number,
): number {
  // The cursor needs one column of its own when it sits past the last letter.
  const need = (from: number) =>
    width(chars.slice(from, cursor).join('')) + (cursor >= chars.length ? 1 : width(chars[cursor]));
  let start = 0;
  while (start < cursor && need(start) > room) start++;
  return start;
}
