/** SGR mouse reporting and a filter that keeps mouse bytes out of readline. */
import { StringDecoder } from 'node:string_decoder';

export interface MouseEvent {
  /** Zero-based terminal column. */
  x: number;
  /** Zero-based terminal row. */
  y: number;
  motion: boolean;
  release: boolean;
  /** SGR button: 0 left, 1 middle, 2 right, 3 none (hover). */
  button?: number;
  /** Wheel direction; absent on click and motion reports. */
  wheel?: 'up' | 'down';
}

/** Any-event tracking plus the SGR extended coordinate encoding. */
export const MOUSE_ON = '\x1b[?1003h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l';

const PREFIX = '\x1b[<';
const REPORT = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const PARTIAL_REPORT = /^\x1b\[<[0-9;]*$/;

/**
 * Node's readline keypress decoder turns `ESC [ < ...` mouse reports into a
 * burst of individual keypresses, so they have to be removed before readline
 * sees them. The returned function accepts raw stdin chunks, returns only the
 * bytes that are not mouse reports, and buffers a split report until it is
 * complete.
 */
export function createMouseFilter(
  onMouse: (event: MouseEvent) => void,
): (chunk: Buffer | string) => string {
  let pending = '';
  const decoder = new StringDecoder('utf8');

  return (chunk: Buffer | string): string => {
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let out = '';

    for (;;) {
      const at = pending.indexOf(PREFIX);
      if (at < 0) {
        const hold = heldPrefix(pending);
        if (hold > 0) {
          out += pending.slice(0, pending.length - hold);
          pending = pending.slice(pending.length - hold);
        } else {
          out += pending;
          pending = '';
        }
        break;
      }

      out += pending.slice(0, at);
      const rest = pending.slice(at);
      const match = REPORT.exec(rest);
      if (match) {
        const button = Number(match[1]);
        const x = Number(match[2]) - 1;
        const y = Number(match[3]) - 1;
        const release = match[4] === 'm';
        const motion = (button & 32) !== 0;
        const wheel = (button & 64) !== 0;
        if (wheel) {
          // Wheel up is 64, wheel down is 65; modifier bits do not matter.
          onMouse({ x, y, motion: false, release: false, wheel: button & 1 ? 'down' : 'up' });
        } else {
          onMouse({ x, y, motion, release, button: button & 3 });
        }
        pending = rest.slice(match[0].length);
        continue;
      }

      if (PARTIAL_REPORT.test(rest)) {
        pending = rest;
        break;
      }

      // Not an SGR report after all. Pass the ESC through and keep scanning.
      out += rest[0];
      pending = rest.slice(1);
    }

    return out;
  };
}

/** Longest suffix of `s` that could be the start of an SGR mouse report. */
function heldPrefix(s: string): number {
  const max = Math.min(PREFIX.length, s.length);
  // A lone ESC is a real key (used to close search), so only hold `ESC [` and
  // longer. Mouse reports arrive atomically in practice.
  for (let n = max; n >= 2; n--) {
    if (s.endsWith(PREFIX.slice(0, n))) return n;
  }
  return 0;
}
