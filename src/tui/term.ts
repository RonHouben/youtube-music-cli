/** Terminal primitives: colour downgrade, styled cells, widths. */

export type ColorMode = 'truecolor' | '256' | '16' | 'none';

export interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  inverse?: boolean;
}

export const RESET = '\x1b[0m';
export const ALT_ON = '\x1b[?1049h';
export const ALT_OFF = '\x1b[?1049l';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';
export const CLEAR = '\x1b[2J\x1b[H';

export function detectColorMode(env: NodeJS.ProcessEnv = process.env): ColorMode {
  if (env.NO_COLOR) return 'none';
  if (String(env.TERM).toLowerCase() === 'dumb') return 'none';
  const ct = String(env.COLORTERM ?? '').toLowerCase();
  if (ct.includes('truecolor') || ct.includes('24bit')) return 'truecolor';
  if (env.TERM_PROGRAM === 'iTerm.app' || env.TERM_PROGRAM === 'WezTerm') return 'truecolor';
  const term = String(env.TERM ?? '').toLowerCase();
  if (term.includes('256')) return '256';
  if (!term) return 'none';
  return '16';
}

export function parseHex(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return [255, 255, 255];
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function lerpHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const [ar, ag, ab] = parseHex(a);
  const [br, bg, bb] = parseHex(b);
  const h = (n: number) => Math.round(n).toString(16).padStart(2, '0');
  return `#${h(ar + (br - ar) * k)}${h(ag + (bg - ag) * k)}${h(ab + (bb - ab) * k)}`;
}

const CUBE = [0, 95, 135, 175, 215, 255];

function nearestCube(v: number): number {
  let best = 0;
  let dist = Infinity;
  for (let i = 0; i < CUBE.length; i++) {
    const d = Math.abs(CUBE[i] - v);
    if (d < dist) {
      dist = d;
      best = i;
    }
  }
  return best;
}

export function rgbTo256([r, g, b]: [number, number, number]): number {
  const ri = nearestCube(r);
  const gi = nearestCube(g);
  const bi = nearestCube(b);
  const cube = 16 + 36 * ri + 6 * gi + bi;
  const avg = (r + g + b) / 3;
  const level = avg > 238 ? 23 : Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const gray = 232 + level;
  const grayVal = 8 + 10 * level;
  const cubeVal = (CUBE[ri] + CUBE[gi] + CUBE[bi]) / 3;
  return Math.abs(grayVal - avg) < Math.abs(cubeVal - avg) ? gray : cube;
}

const BASE16: [number, number, number][] = [
  [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0],
  [0, 0, 128], [128, 0, 128], [0, 128, 128], [192, 192, 192],
  [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0],
  [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
];

export function rgbTo16([r, g, b]: [number, number, number]): number {
  let best = 0;
  let dist = Infinity;
  for (let i = 0; i < BASE16.length; i++) {
    const [rr, gg, bb] = BASE16[i];
    const d = (rr - r) ** 2 + (gg - g) ** 2 + (bb - b) ** 2;
    if (d < dist) {
      dist = d;
      best = i;
    }
  }
  return best;
}

function colorCode(hex: string, bg: boolean, mode: ColorMode): string {
  if (mode === 'none') return '';
  const rgb = parseHex(hex);
  if (mode === 'truecolor') return `${bg ? 48 : 38};2;${rgb[0]};${rgb[1]};${rgb[2]}`;
  if (mode === '256') return `${bg ? 48 : 38};5;${rgbTo256(rgb)}`;
  const i = rgbTo16(rgb);
  if (bg) return String(i < 8 ? 40 + i : 100 + i - 8);
  return String(i < 8 ? 30 + i : 90 + i - 8);
}

const cache = new Map<string, string>();

/** Drop cached escape sequences, e.g. when a whole new artwork palette arrives. */
export function clearStyleCache() {
  cache.clear();
}

export function styleKey(s: Style | null): string {
  if (!s) return '';
  return `${s.fg ?? ''}|${s.bg ?? ''}|${s.bold ? 1 : 0}${s.dim ? 1 : 0}${s.italic ? 1 : 0}${s.inverse ? 1 : 0}`;
}

/** Escape sequence that turns on a style. Returns '' for the default style. */
export function stylePrefix(style: Style | null, mode: ColorMode): string {
  if (!style) return RESET;
  const key = `${mode}:${styleKey(style)}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const parts: string[] = ['0'];
  if (style.bold) parts.push('1');
  if (style.dim) parts.push('2');
  if (style.italic) parts.push('3');
  if (style.inverse) parts.push('7');
  if (style.fg) {
    const code = colorCode(style.fg, false, mode);
    if (code) parts.push(code);
  }
  if (style.bg) {
    const code = colorCode(style.bg, true, mode);
    if (code) parts.push(code);
  }
  const seq = parts.length ? `\x1b[${parts.join(';')}m` : RESET;
  cache.set(key, seq);
  return seq;
}

/** Number of terminal columns a code point occupies. Ambiguous-width glyphs count as 1. */
export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp === 0) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    cp === 0x200d ||
    cp === 0xfe0f ||
    (cp >= 0x200b && cp <= 0x200f)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff)
  ) {
    return 2;
  }
  return 1;
}

export function textWidth(s: string): number {
  let n = 0;
  for (const ch of s) n += charWidth(ch);
  return n;
}

/** Trim to `max` columns, appending an ellipsis when text is cut. */
export function truncate(s: string, max: number): string {
  if (max <= 0) return '';
  if (textWidth(s) <= max) return s;
  let out = '';
  let w = 0;
  for (const ch of s) {
    const cw = charWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

export function padEnd(s: string, width: number): string {
  return s + ' '.repeat(Math.max(0, width - textWidth(s)));
}

export function padStart(s: string, width: number): string {
  return ' '.repeat(Math.max(0, width - textWidth(s))) + s;
}

export function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

/** Greedy word-wrap for plain text; every returned line fits in `width`. */
export function wrapText(text: string, width: number): string[] {
  const out: string[] = [];
  const max = Math.max(1, Math.floor(width));
  for (const paragraph of text.split(/\n+/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (!line) {
        line = textWidth(word) <= max ? word : truncate(word, max);
      } else if (textWidth(line) + 1 + textWidth(word) <= max) {
        line += ` ${word}`;
      } else {
        out.push(line);
        line = textWidth(word) <= max ? word : truncate(word, max);
      }
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}
