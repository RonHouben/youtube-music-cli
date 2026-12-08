/** The TUI stage: static braille cover art plus a live audio visualizer. */
import { Canvas } from './canvas.js';
import { BrailleArt, fallbackArt, type ArtGrid } from './art.js';
import { lerpHex } from './term.js';

export const THEME = {
  amber: '#f0b76b',
  amberBright: '#ffe3b0',
  amberDim: '#8a5a28',
  ember: '#c0701f',
  violet: '#a98be0',
  violetDim: '#5e4f86',
  smoke: '#706459',
  text: '#e6dccb',
  muted: '#9b8f7e',
  faint: '#5f574d',
  alert: '#e8a06a',
  ok: '#9ec98a',
} as const;

export interface Bands {
  bass: number;
  mid: number;
  treble: number;
  energy: number;
}

export type VisualizerMode = 'bars' | 'mirror' | 'dots';

const MODES: Array<{ id: VisualizerMode; name: string }> = [
  { id: 'bars', name: 'spectrum bars' },
  { id: 'mirror', name: 'mirrored bars' },
  { id: 'dots', name: 'audio dots' },
];

const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const DOT_CHARS = ['·', '•', '*', '+', '∙'];
const STILL_MS = 500;
const SCATTER_RADIUS = 5.5;
const COLOR_HOLD_SECONDS = 6;
const COLOR_SPEED_MIN = 0.65;
const COLOR_SPEED_MAX = 3.5;
const COLOR_FADE_MIN = 0.25;
const COLOR_FADE_MAX = 0.9;

interface Dot {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  ch: string;
  color: string;
}

interface Palette {
  primary: string;
  dim: string;
  bright: string;
  secondary: string;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const smoothstep = (n: number) => {
  const t = clamp01(n);
  return t * t * (3 - 2 * t);
};

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue2rgb = (p: number, q: number, t: number) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  let r: number;
  let g: number;
  let b: number;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  const hex = (v: number) =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export class Visualizer {
  bands: Bands = { bass: 0, mid: 0, treble: 0, energy: 0 };

  private readonly art = new BrailleArt();
  private dt = 1 / 12;
  private colorPos = 0;
  private intensity = 0;
  private smooth = new Float32Array(128);
  private peaks = new Float32Array(0);
  private modeIndex = 0;
  private pointer: { x: number; y: number; at: number } | null = null;
  private dots: Dot[] = [];
  private spawnAcc = 0;
  private playing = false;

  private palette: Palette = {
    primary: THEME.amber,
    dim: THEME.ember,
    bright: THEME.amberBright,
    secondary: THEME.violet,
  };

  private layer: Canvas | null = null;
  private voxX = new Float32Array(0);
  private voxY = new Float32Array(0);
  private voxVX = new Float32Array(0);
  private voxVY = new Float32Array(0);

  constructor() {
    this.art.setGrid(fallbackArt());
  }

  setGrid(grid: ArtGrid) {
    this.art.setGrid(grid);
    this.colorPos = 0;
    this.intensity = 0;
    this.clearMotion();
  }

  setPointer(x: number, y: number, at = Date.now()) {
    this.pointer = { x, y, at };
  }

  clearPointer() {
    this.pointer = null;
  }

  get modeName(): string {
    return MODES[this.modeIndex].name;
  }

  cycleMode(): string {
    this.modeIndex = (this.modeIndex + 1) % MODES.length;
    this.clearMotion();
    return this.modeName;
  }

  update(dt: number, freq: number[] | null, playing: boolean) {
    this.dt = Math.max(0.001, Math.min(0.2, dt));
    this.playing = playing;

    const n = this.smooth.length;
    if (freq && freq.length) {
      const k = Math.min(1, this.dt * 9);
      for (let i = 0; i < n; i++) {
        const target = clamp01((freq[i] ?? 0) / 255);
        this.smooth[i] += (target - this.smooth[i]) * k;
      }
    } else {
      const k = Math.min(1, this.dt * 3);
      for (let i = 0; i < n; i++) this.smooth[i] += (0 - this.smooth[i]) * k;
    }

    const avg = (from: number, to: number) => {
      let sum = 0;
      let count = 0;
      for (let i = from; i < to && i < n; i++) {
        sum += this.smooth[i];
        count++;
      }
      return count ? sum / count : 0;
    };

    this.bands = {
      bass: avg(1, Math.max(4, Math.round(n * 0.1))),
      mid: avg(Math.round(n * 0.1), Math.round(n * 0.36)),
      treble: avg(Math.round(n * 0.36), Math.round(n * 0.78)),
      energy: avg(0, Math.round(n * 0.78)),
    };

    // Energy drives both how quickly the palette advances and how much of each
    // segment is spent cross-fading, so loud passages mix colours continuously.
    this.intensity = clamp01(this.bands.energy * 2.2 + this.bands.bass * 0.6);
    const speed =
      COLOR_SPEED_MIN + this.intensity * (COLOR_SPEED_MAX - COLOR_SPEED_MIN);
    this.colorPos += (this.dt * speed) / COLOR_HOLD_SECONDS;
  }

  draw(cv: Canvas, x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;

    this.art.draw(cv, x, y, w, h);
    this.refreshPalette();
    if (h < 5) return;

    const bandH = Math.max(3, Math.min(12, Math.round(h * 0.3), h - 1));
    const bandTop = h - bandH;
    const layer = this.ensureLayer(w, bandH);
    layer.clear();

    const mode = MODES[this.modeIndex].id;
    if (mode === 'bars') this.drawBars(layer, w, bandH);
    else if (mode === 'mirror') this.drawMirror(layer, w, bandH);
    else this.drawDots(layer, w, bandH);

    const pointer = this.pointerInBand(w, h, bandTop);
    this.updateVoxels(w, bandH, bandTop, pointer);
    this.drawVoxels(cv, layer, x, y, w, h, bandTop);
  }

  /** Reset transient motion (used when switching to a new track or mode). */
  reset() {
    this.clearMotion();
  }

  private clearMotion() {
    this.dots = [];
    this.spawnAcc = 0;
    this.peaks.fill(0);
    this.voxX.fill(0);
    this.voxY.fill(0);
    this.voxVX.fill(0);
    this.voxVY.fill(0);
  }

  private ensureLayer(w: number, h: number): Canvas {
    if (!this.layer || this.layer.w !== w || this.layer.h !== h) {
      this.layer = new Canvas(w, h);
    }
    return this.layer;
  }

  private pointerInBand(w: number, h: number, bandTop: number) {
    const p = this.pointer;
    if (!p || p.x < 0 || p.x >= w || p.y < bandTop || p.y >= h) return null;
    return p;
  }

  /** Smoothly cross-fade between the cover's distinct prominent colours. */
  private blendProminent(): [number, number, number] | null {
    const colors = this.art.prominentColors();
    if (!colors.length) return null;
    if (colors.length === 1) {
      return rgbToHsl(colors[0][0], colors[0][1], colors[0][2]);
    }

    const position = this.colorPos;
    const index = Math.floor(position) % colors.length;
    const frac = position - Math.floor(position);
    const fade =
      COLOR_FADE_MIN + this.intensity * (COLOR_FADE_MAX - COLOR_FADE_MIN);
    const t = smoothstep((frac - (1 - fade)) / fade);
    if (t <= 0) {
      const c = colors[index];
      return rgbToHsl(c[0], c[1], c[2]);
    }

    const next = colors[(index + 1) % colors.length];
    const a = rgbToHsl(colors[index][0], colors[index][1], colors[index][2]);
    const b = rgbToHsl(next[0], next[1], next[2]);
    let dh = b[0] - a[0];
    if (dh > 0.5) dh -= 1;
    else if (dh < -0.5) dh += 1;
    return [
      (a[0] + dh * t + 1) % 1,
      a[1] + (b[1] - a[1]) * t,
      a[2] + (b[2] - a[2]) * t,
    ];
  }

  private refreshPalette() {
    const blended = this.blendProminent();
    if (!blended) return;
    const avg = this.art.averageColor();
    const [h, s, l] = blended;

    // Keep each prominent colour's identity, but pull its lightness towards a
    // readable range for the artwork's overall tone (light art -> darker glyphs).
    const lum = avg
      ? (0.299 * avg[0] + 0.587 * avg[1] + 0.114 * avg[2]) / 255
      : l;
    let base = lum < 0.5 ? Math.max(l, 0.48) : Math.min(l, 0.52);
    base = Math.min(0.88, Math.max(0.18, base));
    const sat = s < 0.12 ? s : Math.min(0.95, Math.max(0.45, s));
    this.palette = {
      primary: hslToHex(h, sat, base),
      dim: hslToHex(h, sat, Math.max(0.18, base - 0.2)),
      bright: hslToHex(h, Math.min(0.95, sat * 0.95 + 0.05), Math.min(0.92, base + 0.18)),
      secondary: hslToHex((h + 0.06) % 1, sat, base),
    };
  }

  private gain(bins: number): number {
    let loudest = 0.08;
    for (let i = 1; i < bins; i++) loudest = Math.max(loudest, this.smooth[i]);
    return 1 / loudest;
  }

  private drawBars(cv: Canvas, w: number, h: number) {
    const bins = Math.min(this.smooth.length, 64);
    const gain = this.gain(bins);
    if (this.peaks.length !== w) this.peaks = new Float32Array(w);
    const baseY = h - 1;

    for (let c = 0; c < w; c++) {
      const t = w === 1 ? 0 : c / (w - 1);
      const bin = Math.min(bins - 2, Math.floor(Math.pow(t, 1.25) * (bins - 2)));
      const raw = Math.min(
        1,
        Math.max(this.smooth[bin], this.smooth[bin + 1] * 0.8) * gain,
      );
      const level = Math.pow(clamp01(raw), 1.35) * h;
      this.peaks[c] = Math.max(this.peaks[c] - this.dt * 2.5, level);

      const full = Math.floor(level);
      const frac = level - full;
      for (let r = 0; r < full && r < h; r++) {
        const color = lerpHex(this.palette.dim, this.palette.bright, r / Math.max(1, h - 1));
        cv.set(c, baseY - r, '█', { fg: color });
      }
      if (full < h && frac > 0.08) {
        const idx = Math.max(0, Math.min(BLOCKS.length - 1, Math.round(frac * BLOCKS.length) - 1));
        const color = lerpHex(
          this.palette.dim,
          this.palette.bright,
          full / Math.max(1, h - 1),
        );
        cv.set(c, baseY - full, BLOCKS[idx], { fg: color });
      }

      const peak = Math.round(this.peaks[c]);
      if (peak > full + 1 && peak < h) {
        cv.set(c, baseY - peak, '▔', { fg: this.palette.bright, dim: true });
      }
    }
  }

  private drawMirror(cv: Canvas, w: number, h: number) {
    const bins = Math.min(this.smooth.length, 48);
    const gain = this.gain(bins);
    if (this.peaks.length !== w) this.peaks = new Float32Array(w);
    const baseY = h - 1;
    const mid = (w - 1) / 2;
    const steps = Math.floor(mid) + 1;

    for (let i = 0; i < steps; i++) {
      const t = steps <= 1 ? 0 : i / (steps - 1);
      const bin = Math.min(bins - 2, Math.floor(t * (bins - 2)));
      const raw = Math.min(
        1,
        Math.max(this.smooth[bin], this.smooth[bin + 1] * 0.8) * gain,
      );
      const level = Math.pow(clamp01(raw), 1.35) * h;
      const left = Math.floor(mid) - i;
      const right = Math.ceil(mid) + i;

      for (const col of left === right ? [left] : [left, right]) {
        if (col < 0 || col >= w) continue;
        this.peaks[col] = Math.max(this.peaks[col] - this.dt * 2.5, level);
        const full = Math.floor(level);
        const frac = level - full;
        for (let r = 0; r < full && r < h; r++) {
          const color = lerpHex(
            this.palette.dim,
            this.palette.bright,
            r / Math.max(1, h - 1),
          );
          cv.set(col, baseY - r, '█', { fg: color });
        }
        if (full < h && frac > 0.08) {
          const idx = Math.max(
            0,
            Math.min(BLOCKS.length - 1, Math.round(frac * BLOCKS.length) - 1),
          );
          const color = lerpHex(
            this.palette.dim,
            this.palette.bright,
            full / Math.max(1, h - 1),
          );
          cv.set(col, baseY - full, BLOCKS[idx], { fg: color });
        }
        const peak = Math.round(this.peaks[col]);
        if (peak > full + 1 && peak < h) {
          cv.set(col, baseY - peak, '▔', { fg: this.palette.bright, dim: true });
        }
      }
    }
  }

  private drawDots(cv: Canvas, w: number, h: number) {
    this.updateDots(w, h);
    for (const dot of this.dots) {
      cv.set(Math.round(dot.x), Math.round(dot.y), dot.ch, {
        fg: dot.color,
        dim: dot.life < dot.max * 0.35,
      });
    }
  }

  private updateDots(w: number, h: number) {
    const rate = (this.playing ? 3 : 0.8) + this.bands.energy * 28 + this.bands.bass * 10;
    this.spawnAcc += rate * this.dt;
    while (this.spawnAcc >= 1 && this.dots.length < 100) {
      this.spawnAcc -= 1;
      const life = 2.5 + Math.random() * 3;
      this.dots.push({
        x: Math.random() * w,
        y: h - 1,
        vx: (Math.random() - 0.5) * 4,
        vy: -(2 + Math.random() * 8),
        life,
        max: life,
        ch: DOT_CHARS[Math.floor(Math.random() * DOT_CHARS.length)],
        color:
          Math.random() < 0.5
            ? this.palette.primary
            : Math.random() < 0.5
              ? this.palette.bright
              : this.palette.secondary,
      });
    }

    const kept: Dot[] = [];
    for (const dot of this.dots) {
      dot.life -= this.dt;
      if (dot.life <= 0) continue;
      dot.x += dot.vx * this.dt;
      dot.y += dot.vy * this.dt;
      dot.vy += 1.2 * this.dt;
      dot.vx *= Math.pow(0.98, this.dt * 60);
      if (dot.x < 0 || dot.x >= w || dot.y < 0 || dot.y >= h) continue;
      kept.push(dot);
    }
    this.dots = kept;
  }

  private updateVoxels(
    w: number,
    bandH: number,
    bandTop: number,
    pointer: { x: number; y: number; at: number } | null,
  ) {
    const n = w * bandH;
    if (this.voxX.length !== n) {
      this.voxX = new Float32Array(n);
      this.voxY = new Float32Array(n);
      this.voxVX = new Float32Array(n);
      this.voxVY = new Float32Array(n);
    }

    const step = Math.max(0.2, Math.min(3, this.dt * 60));
    const drag = Math.pow(0.97, step);
    const spring = 1 - Math.pow(0.95, step);
    const moving = pointer !== null && Date.now() - pointer.at <= STILL_MS;
    const px = pointer ? pointer.x : 0;
    const py = pointer ? pointer.y - bandTop : 0;

    for (let i = 0; i < n; i++) {
      let vx = this.voxVX[i];
      let vy = this.voxVY[i];

      if (moving) {
        const cx = i % w;
        const cy = Math.floor(i / w);
        const dx = cx + this.voxX[i] - px;
        const dy = (cy + this.voxY[i] - py) * 2;
        const dist = Math.hypot(dx, dy);
        if (dist < SCATTER_RADIUS && dist > 1e-4) {
          const force = (1 - dist / SCATTER_RADIUS) * 3;
          const angle = Math.atan2(dy, dx);
          vx += Math.cos(angle) * force * 0.2 * step;
          vy += (Math.sin(angle) * force * 0.2 * step) / 2;
        }
      }

      vx *= drag;
      vy *= drag;
      const cap = 2.5;
      vx = Math.max(-cap, Math.min(cap, vx));
      vy = Math.max(-cap, Math.min(cap, vy));

      let ox = this.voxX[i] + vx;
      let oy = this.voxY[i] + vy;
      ox -= ox * spring;
      oy -= oy * spring;
      if (Math.abs(ox) > 30 || Math.abs(oy) > 30) {
        ox = 0;
        oy = 0;
        vx = 0;
        vy = 0;
      }

      this.voxX[i] = ox;
      this.voxY[i] = oy;
      this.voxVX[i] = vx;
      this.voxVY[i] = vy;
    }
  }

  private drawVoxels(
    cv: Canvas,
    layer: Canvas,
    x: number,
    y: number,
    w: number,
    h: number,
    bandTop: number,
  ) {
    for (let cy = 0; cy < layer.h; cy++) {
      for (let cx = 0; cx < w; cx++) {
        const cell = layer.cells[cy * w + cx];
        if (!cell || cell.ch === ' ' || cell.ch === '') continue;
        const i = cy * w + cx;
        const sx = x + cx + Math.round(this.voxX[i]);
        const sy = y + bandTop + cy + Math.round(this.voxY[i]);
        if (sx < x || sx >= x + w || sy < y || sy >= y + h) continue;
        cv.set(sx, sy, cell.ch, cell.style);
      }
    }
  }
}
