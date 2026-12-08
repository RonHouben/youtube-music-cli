/** Static braille album art for the TUI stage. */
import type { Canvas } from './canvas.js';
import { clearStyleCache, lerpHex, parseHex } from './term.js';

/** The glyph ramp used by the embedded ASCII art on aiartweekly.com. */
export const ASCII_CHARSET =
  ' .`^",:;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$';

export interface ArtCell {
  ch: string;
  fg: string;
}

export interface ArtGrid {
  cols: number;
  rows: number;
  /** Row-major cells. */
  cells: ArtCell[];
}

/** The compact form the player page returns; colours are packed 0xRRGGBB. */
export interface ArtPixelGrid {
  cols: number;
  rows: number;
  chars: string;
  colors: number[];
}

const MAX_COLS = 240;
const MAX_ROWS = 120;

/** Braille dot bit for [row][column] in a 2x4 cell. */
const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
];

/** 4x2 ordered-dither matrix used by the braille renderer. */
const BRAILLE_BAYER = [
  [0, 4],
  [6, 2],
  [3, 7],
  [5, 1],
];

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

function hex(n: number): string {
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
}

/** Turn the page's packed pixel grid into drawing cells. */
export function gridFromPixels(p: ArtPixelGrid): ArtGrid {
  const n = Math.max(0, p.cols * p.rows);
  const cells = new Array<ArtCell>(n);
  for (let i = 0; i < n; i++) {
    cells[i] = {
      ch: p.chars[i] ?? ' ',
      fg: hex(p.colors[i] ?? 0),
    };
  }
  return { cols: p.cols, rows: p.rows, cells };
}

/**
 * A self-contained blue-hour scene used until the album art arrives (or when
 * the page cannot give us the cover at all). It is generated, so the TUI works
 * offline and without shipping a third-party image.
 */
export function fallbackArt(cols = 160, rows = 44): ArtGrid {
  const cells = new Array<ArtCell>(Math.max(0, cols * rows));
  const chars = ASCII_CHARSET;
  for (let y = 0; y < rows; y++) {
    const v = rows <= 1 ? 0 : y / (rows - 1);
    for (let x = 0; x < cols; x++) {
      const u = cols <= 1 ? 0 : x / (cols - 1);
      const sun = Math.exp(-(((u - 0.52) / 0.19) ** 2 + ((v - 0.62) / 0.22) ** 2) * 1.6);
      const glow = Math.exp(-(((u - 0.52) / 0.42) ** 2 + ((v - 0.62) / 0.5) ** 2));
      const ripple = 0.5 + 0.5 * Math.sin((u * 9 + v * 4) * Math.PI + Math.sin(v * 8) * 1.4);
      const grain = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
      const sparkle = grain - Math.floor(grain) > 0.992 ? 0.18 : 0;
      const lum = clamp01(
        0.16 + sun * 0.62 + glow * 0.18 + ripple * 0.08 * (1 - sun) + (1 - v) * 0.06 + sparkle,
      );
      const gi = Math.min(chars.length - 1, Math.floor(lum * chars.length));
      const fg =
        sun > 0.45 || lum > 0.64
          ? lerpHex('#c0701f', '#ffe3b0', clamp01((lum - 0.55) / 0.45))
          : lerpHex('#1f3f7a', '#8fb4e8', clamp01(lum / 0.64));
      cells[y * cols + x] = { ch: chars[gi], fg };
    }
  }
  return { cols, rows, cells };
}

interface ParticleSnapshot {
  x: number;
  y: number;
  hx: number;
  hy: number;
  ch: string;
}

interface ColorBucket {
  n: number;
  weight: number;
  r: number;
  g: number;
  b: number;
}

const MAX_PROMINENT = 4;
const MIN_PROMINENT_DISTANCE = 80;

/**
 * A static braille rendering of the album art. The audio visualizer handles the
 * foreground motion; this layer only resamples the cover to the stage grid.
 */
export class BrailleArt {
  private source: ArtGrid | null = null;
  private cols = 0;
  private rows = 0;
  private glyphs: string[] = [];
  private colors: string[] = [];
  private xs: number[] = [];
  private ys: number[] = [];
  private offX = 0;
  private offY = 0;
  private avg: [number, number, number] | null = null;
  private dominant: [number, number, number] | null = null;
  private prominent: Array<[number, number, number]> = [];

  setGrid(grid: ArtGrid) {
    this.source = grid;
    this.cols = 0;
    this.rows = 0;
    this.glyphs = [];
    this.colors = [];
    this.xs = [];
    this.ys = [];
    this.avg = null;
    this.dominant = null;
    this.prominent = [];
    clearStyleCache();
  }

  /** Average colour of the visible (lit) braille cells. */
  averageColor(): [number, number, number] | null {
    return this.avg;
  }

  /**
   * The cover's dominant colour: the most common coarse RGB bucket among the
   * lit cells, preferring a coloured region over a white/black background when
   * the cover has one.
   */
  dominantColor(): [number, number, number] | null {
    return this.dominant;
  }

  /** Distinct prominent colours, dominant first, for the visualizer palette. */
  prominentColors(): Array<[number, number, number]> {
    return this.prominent;
  }

  private layout(stageW: number, stageH: number) {
    const src = this.source;
    if (!src || src.cols <= 0 || src.rows <= 0 || stageW <= 0 || stageH <= 0) return;

    const fit = Math.min(stageW / src.cols, stageH / src.rows);
    const cols = Math.max(1, Math.min(MAX_COLS, Math.min(stageW, Math.round(src.cols * fit))));
    const rows = Math.max(1, Math.min(MAX_ROWS, Math.min(stageH, Math.round(src.rows * fit))));

    this.offX = Math.floor((stageW - cols) / 2);
    this.offY = Math.floor((stageH - rows) / 2);
    if (cols === this.cols && rows === this.rows) return;

    this.cols = cols;
    this.rows = rows;

    const glyphs: string[] = [];
    const colors: string[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let colorCount = 0;
    const buckets = new Map<number, ColorBucket>();
    const rgbHex = (rgb: [number, number, number]) =>
      hex((Math.round(rgb[0]) << 16) | (Math.round(rgb[1]) << 8) | Math.round(rgb[2]));

    // 2x4 dots per cell. Ordered dithering keeps tone instead of a hard
    // luminance threshold; the dot colour is the average of the lit subpixels.
    for (let y = 0; y < rows; y++) {
      const sy0 = Math.floor((y * src.rows) / rows);
      const sy1 = Math.max(
        sy0 + 1,
        Math.min(src.rows, Math.floor(((y + 1) * src.rows) / rows)),
      );
      for (let x = 0; x < cols; x++) {
        const sx0 = Math.floor((x * src.cols) / cols);
        const sx1 = Math.max(
          sx0 + 1,
          Math.min(src.cols, Math.floor(((x + 1) * src.cols) / cols)),
        );
        let bits = 0;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;

        for (let row = 0; row < 4; row++) {
          const syy = Math.min(
            src.rows - 1,
            Math.floor(sy0 + ((row + 0.5) * (sy1 - sy0)) / 4),
          );
          for (let col = 0; col < 2; col++) {
            const sxx = Math.min(
              src.cols - 1,
              Math.floor(sx0 + ((col + 0.5) * (sx1 - sx0)) / 2),
            );
            const cell = src.cells[syy * src.cols + sxx];
            if (!cell || cell.ch === ' ') continue;
            const [cr, cg, cb] = parseHex(cell.fg);
            const lum = (0.299 * cr + 0.587 * cg + 0.114 * cb) / 255;
            const threshold = (BRAILLE_BAYER[row][col] + 0.5) / 8;
            if (lum <= threshold) continue;
            bits |= BRAILLE_BITS[row][col];
            r += cr;
            g += cg;
            b += cb;
            n++;
          }
        }

        if (!bits || !n) continue;
        xs.push(x);
        ys.push(y);
        glyphs.push(String.fromCharCode(0x2800 | bits));
        colors.push(rgbHex([r / n, g / n, b / n]));
        sumR += r / n;
        sumG += g / n;
        sumB += b / n;
        colorCount++;

        const ri = Math.round(r / n);
        const gi = Math.round(g / n);
        const bi = Math.round(b / n);
        const key = ((ri >> 4) << 8) | ((gi >> 4) << 4) | (bi >> 4);
        const chroma = Math.max(ri, gi, bi) - Math.min(ri, gi, bi);
        const weight = 1 + chroma / 64;
        const bucket = buckets.get(key);
        if (bucket) {
          bucket.n++;
          bucket.weight += weight;
          bucket.r += ri;
          bucket.g += gi;
          bucket.b += bi;
        } else {
          buckets.set(key, { n: 1, weight, r: ri, g: gi, b: bi });
        }
      }
    }

    this.glyphs = glyphs;
    this.colors = colors;
    this.xs = xs;
    this.ys = ys;
    this.avg = colorCount
      ? [sumR / colorCount, sumG / colorCount, sumB / colorCount]
      : null;

    let best: ColorBucket | null = null;
    let colored: ColorBucket | null = null;
    let coloredCount = 0;
    for (const bucket of buckets.values()) {
      if (!best || bucket.weight > best.weight) best = bucket;
      const er = bucket.r / bucket.n;
      const eg = bucket.g / bucket.n;
      const eb = bucket.b / bucket.n;
      const chroma = Math.max(er, eg, eb) - Math.min(er, eg, eb);
      if (chroma >= 28) {
        coloredCount += bucket.n;
        if (!colored || bucket.weight > colored.weight) colored = bucket;
      }
    }

    // A neutral background (white paper, black sleeve) usually covers more area
    // than the artwork's accent. Prefer a genuinely coloured region when one
    // covers a meaningful share of the cover; a monochrome cover stays neutral.
    const winner = colored && coloredCount >= colorCount * 0.04 ? colored : best;
    this.dominant = winner
      ? [winner.r / winner.n, winner.g / winner.n, winner.b / winner.n]
      : null;

    const prominent: Array<[number, number, number]> = [];
    if (this.dominant) prominent.push(this.dominant);
    const ranked = [...buckets.values()].sort((a, b) => b.weight - a.weight);
    for (const bucket of ranked) {
      if (prominent.length >= MAX_PROMINENT) break;
      if (bucket.n < Math.max(2, colorCount * 0.01)) continue;
      const rgb: [number, number, number] = [
        bucket.r / bucket.n,
        bucket.g / bucket.n,
        bucket.b / bucket.n,
      ];
      const distinct = prominent.every((p) => {
        const dr = p[0] - rgb[0];
        const dg = p[1] - rgb[1];
        const db = p[2] - rgb[2];
        return dr * dr + dg * dg + db * db >= MIN_PROMINENT_DISTANCE ** 2;
      });
      if (distinct) prominent.push(rgb);
    }
    this.prominent = prominent;
  }

  draw(cv: Canvas, ox: number, oy: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    this.layout(w, h);
    for (let i = 0; i < this.glyphs.length; i++) {
      const sx = ox + this.offX + this.xs[i];
      const sy = oy + this.offY + this.ys[i];
      if (sx < ox || sx >= ox + w || sy < oy || sy >= oy + h) continue;
      cv.set(sx, sy, this.glyphs[i], { fg: this.colors[i] });
    }
  }
}
