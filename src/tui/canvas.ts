/** A cell grid with diffed repainting. */
import {
  RESET,
  charWidth,
  styleKey,
  stylePrefix,
  type ColorMode,
  type Style,
} from './term.js';

export interface Cell {
  ch: string;
  style: Style | null;
}

export class Canvas {
  cells: Cell[];

  constructor(
    public w: number,
    public h: number,
  ) {
    this.cells = Canvas.blank(w, h);
  }

  private static blank(w: number, h: number): Cell[] {
    const n = Math.max(0, w * h);
    const out: Cell[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = { ch: ' ', style: null };
    return out;
  }

  resize(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.cells = Canvas.blank(w, h);
  }

  clear() {
    for (const c of this.cells) {
      c.ch = ' ';
      c.style = null;
    }
  }

  set(x: number, y: number, ch: string, style: Style | null = null) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = y * this.w + x;
    this.cells[i] = { ch, style };
    // A double-width glyph covers the next column; mark it so we don't draw there.
    if (charWidth(ch) === 2 && x + 1 < this.w) {
      this.cells[i + 1] = { ch: '', style: null };
    }
  }

  /** Draw text, clipped to [x, x + max) columns. Returns the end column. */
  text(x: number, y: number, s: string, style: Style | null = null, max = Infinity): number {
    let cx = x;
    for (const ch of s) {
      const cw = charWidth(ch);
      if (cw === 0) continue;
      if (cx + cw > x + max) break;
      if (cx >= this.w) break;
      this.set(cx, y, ch, style);
      cx += cw;
    }
    return cx;
  }

  fill(x: number, y: number, w: number, ch: string, style: Style | null = null) {
    for (let i = 0; i < w; i++) this.set(x + i, y, ch, style);
  }

  hline(x: number, y: number, w: number, ch = '─', style: Style | null = null) {
    this.fill(x, y, w, ch, style);
  }

  vline(x: number, y: number, h: number, ch = '│', style: Style | null = null) {
    for (let i = 0; i < h; i++) this.set(x, y + i, ch, style);
  }

  /**
   * Serialise the grid, emitting only rows that differ from `prev`.
   * `prev` is the array of rendered rows returned by the previous call.
   */
  render(prev: string[] | null, mode: ColorMode): { data: string; lines: string[] } {
    const lines: string[] = [];
    let data = '';

    for (let y = 0; y < this.h; y++) {
      const line = this.renderRow(y, mode);
      lines.push(line);
      const before = prev?.[y];
      if (prev === null) {
        data += `\x1b[${y + 1};1H${line}\x1b[K`;
      } else if (before !== line) {
        data += `\x1b[${y + 1};1H${line}\x1b[K`;
      }
    }

    return { data, lines };
  }

  private renderRow(y: number, mode: ColorMode): string {
    const row = this.cells.slice(y * this.w, (y + 1) * this.w);
    let last = -1;
    for (let i = 0; i < row.length; i++) {
      if (row[i].ch !== ' ' || row[i].style?.bg) last = i;
    }
    if (last < 0) return RESET;

    let out = '';
    let current = '\u0000';
    let run = '';
    let runKey: string | null = null;
    let runStyle: Style | null = null;

    const flush = () => {
      if (!run) return;
      const prefix = stylePrefix(runStyle, mode);
      if (prefix !== current) {
        out += prefix;
        current = prefix;
      }
      out += run;
      run = '';
    };

    for (let i = 0; i <= last; i++) {
      const cell = row[i];
      if (cell.ch === '') continue; // continuation of a wide glyph
      const key = styleKey(cell.style);
      if (key !== runKey) {
        flush();
        runKey = key;
        runStyle = cell.style;
      }
      run += cell.ch;
    }
    flush();
    return `${out}${RESET}`;
  }
}
