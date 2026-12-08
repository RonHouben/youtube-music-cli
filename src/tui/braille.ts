/** Sub-cell drawing on a 2x4 braille grid. */
import type { Canvas } from './canvas.js';
import type { Style } from './term.js';

const BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

export class Dots {
  readonly dw: number;
  readonly dh: number;
  private bits: Uint8Array;
  private styles: (Style | null)[];

  constructor(
    readonly cols: number,
    readonly rows: number,
  ) {
    this.dw = Math.max(0, cols) * 2;
    this.dh = Math.max(0, rows) * 4;
    const n = Math.max(0, cols * rows);
    this.bits = new Uint8Array(n);
    this.styles = new Array(n).fill(null);
  }

  clear() {
    this.bits.fill(0);
    this.styles.fill(null);
  }

  set(x: number, y: number, style?: Style | null) {
    x = Math.round(x);
    y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.dw || y >= this.dh) return;
    const i = (y >> 2) * this.cols + (x >> 1);
    this.bits[i] |= BITS[y & 3][x & 1];
    if (style) this.styles[i] = style;
  }

  private static distance(ax: number, ay: number, bx: number, by: number): number {
    return Math.hypot(ax - bx, ay - by);
  }

  line(x0: number, y0: number, x1: number, y1: number, style?: Style | null) {
    x0 = Math.round(x0);
    y0 = Math.round(y0);
    x1 = Math.round(x1);
    y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      this.set(x0, y0, style);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x0 += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y0 += sy;
      }
    }
  }

  ring(cx: number, cy: number, r: number, thickness = 0.7, style?: Style | null) {
    const outer = Math.ceil(r + thickness);
    for (let y = Math.floor(cy - outer); y <= cy + outer; y++) {
      for (let x = Math.floor(cx - outer); x <= cx + outer; x++) {
        if (Math.abs(Dots.distance(x, y, cx, cy) - r) <= thickness) this.set(x, y, style);
      }
    }
  }

  disc(cx: number, cy: number, r: number, style?: Style | null) {
    const rr = r * r;
    for (let y = Math.floor(cy - r); y <= cy + r; y++) {
      for (let x = Math.floor(cx - r); x <= cx + r; x++) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy <= rr) this.set(x, y, style);
      }
    }
  }

  arc(cx: number, cy: number, r: number, from: number, to: number, style?: Style | null) {
    const steps = Math.max(10, Math.ceil(Math.abs(to - from) * r * 1.2));
    for (let i = 0; i <= steps; i++) {
      const a = from + ((to - from) * i) / steps;
      this.set(cx + Math.cos(a) * r, cy + Math.sin(a) * r, style);
    }
  }

  isEmpty(): boolean {
    for (const b of this.bits) if (b) return false;
    return true;
  }

  drawTo(cv: Canvas, ox: number, oy: number, style?: Style) {
    for (let cy = 0; cy < this.rows; cy++) {
      for (let cx = 0; cx < this.cols; cx++) {
        const i = cy * this.cols + cx;
        const b = this.bits[i];
        if (!b) continue;
        cv.set(ox + cx, oy + cy, String.fromCharCode(0x2800 + b), this.styles[i] ?? style ?? null);
      }
    }
  }
}
