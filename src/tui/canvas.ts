/** A cell grid with diffed repainting. */
import {
  RESET,
  charWidth,
  lerpHex,
  styleKey,
  stylePrefix,
  type ColorMode,
  type Style,
} from './term.js';

export interface Cell {
  ch: string;
  style: Style | null;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * A centred modal box: about 70% of the screen, at least 60×14 when that
 * fits, and always leaving a one-cell margin so the screen behind shows.
 */
export function modalRect(screenW: number, screenH: number): Rect {
  const fit = (size: number, floor: number) => {
    const max = Math.max(1, size - 2);
    return Math.max(Math.min(floor, max), Math.min(max, Math.round(size * 0.7)));
  };
  const w = fit(screenW, 60);
  const h = fit(screenH, 14);
  return {
    x: Math.floor((screenW - w) / 2),
    y: Math.floor((screenH - h) / 2),
    w,
    h,
  };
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
   * Darken everything drawn so far toward black by `amount` (0–1), so a
   * modal drawn on top stands out while the screen behind stays readable.
   */
  dim(amount: number) {
    const k = Math.max(0, Math.min(1, amount));
    for (const cell of this.cells) {
      const s = cell.style;
      if (!s) {
        if (cell.ch.trim()) cell.style = { dim: true };
        continue;
      }
      // Styles may be shared between cells, so build a new one.
      cell.style = {
        ...s,
        fg: s.fg ? lerpHex(s.fg, '#000000', k) : undefined,
        bg: s.bg ? lerpHex(s.bg, '#000000', k) : undefined,
        dim: s.fg ? s.dim : true,
        bold: false,
      };
    }
  }

  /**
   * Blank any double-width glyph cut by the edges of a rectangle, so drawing
   * inside it cannot leave half a glyph that shifts the rest of the row.
   */
  clip(x: number, y: number, w: number, h: number) {
    for (let r = Math.max(0, y); r < Math.min(this.h, y + h); r++) {
      const row = r * this.w;
      // A wide glyph starting just left of the box spills into it.
      const before = this.cells[row + x - 1];
      if (x > 0 && x <= this.w && charWidth(before.ch) === 2) {
        this.cells[row + x - 1] = { ch: ' ', style: before.style };
      }
      // A wide glyph starting on the box's last column spills out of it.
      const end = x + w;
      if (end >= 0 && end < this.w && this.cells[row + end].ch === '') {
        this.cells[row + end] = { ch: ' ', style: null };
      }
    }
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
