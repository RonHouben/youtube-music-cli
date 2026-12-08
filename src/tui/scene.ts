/** The TUI stage: static braille cover art plus a live audio visualizer. */
import { Canvas } from './canvas.js';
import { BrailleArt, fallbackArt, type ArtGrid } from './art.js';
import { Dots } from './braille.js';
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

export const MODES = [
  { id: 'bars', name: 'spectrum bars' },
  { id: 'mirror', name: 'mirrored bars' },
  { id: 'dots', name: 'audio dots' },
  { id: 'scope', name: 'oscilloscope ribbon' },
  { id: 'radial', name: 'radial spectrum', full: true },
  { id: 'flow', name: 'flow field' },
  { id: 'orbit', name: 'orbiting particles', full: true },
  { id: 'rain', name: 'frequency rain', full: true },
  { id: 'lissajous', name: 'Lissajous scope', full: true },
] as const;

export type VisualizerMode = (typeof MODES)[number]['id'];

const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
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
  private fromIndex: number | null = null;
  private transition = 1;
  private morphSec = 1.4;
  private pending: { index: number; duration: number; since: number } | null = null;
  private mask = new Float32Array(0);
  private readonly bandCanvases: Array<Canvas | null> = [null, null];
  private readonly stageCanvases: Array<Canvas | null> = [null, null];
  private mixCanvas: Canvas | null = null;
  private pointer: { x: number; y: number; at: number } | null = null;
  private dots: Dot[] = [];
  private spawnAcc = 0;
  private playing = false;
  private wave: number[] | null = null;
  private leftCh: number[] | null = null;
  private rightCh: number[] | null = null;
  private scopeDots: Dots | null = null;
  private scopeY = new Float32Array(0);
  private radialDots: Dots | null = null;
  private radialR = new Float32Array(0);
  private radialTarget = new Float32Array(0);
  private beat = 0;
  private time = 0;
  private lastBeat = -1;
  private energyHistory: number[] = [];
  private flow: Array<{ x: number; y: number; vx: number; vy: number }> = [];
  private orbits: Array<{ r: number; phase: number; speed: number; bin: number }> = [];
  private orbitR = new Float32Array(0);
  private rain: Array<{ x: number; y: number; speed: number; bin: number; ch: string }> = [];
  private rainW = 0;
  private overlayDots: Dots | null = null;
  private lissX = new Float32Array(0);
  private lissY = new Float32Array(0);

  private palette: Palette = {
    primary: THEME.amber,
    dim: THEME.ember,
    bright: THEME.amberBright,
    secondary: THEME.violet,
  };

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

  get modeId(): VisualizerMode {
    return MODES[this.modeIndex].id;
  }

  /** True while the outgoing and incoming modes are still blended. */
  get morphing(): boolean {
    return this.fromIndex !== null && this.transition < 1;
  }

  cycleMode(delta = 1): string {
    const index = (this.modeIndex + delta + MODES.length) % MODES.length;
    this.beginMorph(index, true, 1.1);
    return this.modeName;
  }

  /**
   * Switch modes. With `morph`, the two are cross-faded for `duration`
   * seconds; with `onBeat`, the fade waits for the next detected beat.
   */
  setMode(
    id: VisualizerMode,
    opts: { morph?: boolean; duration?: number; onBeat?: boolean } = {},
  ): string {
    const index = MODES.findIndex((mode) => mode.id === id);
    if (index < 0) return this.modeName;
    if (index === this.modeIndex && this.fromIndex === null) {
      this.pending = null;
      return this.modeName;
    }
    const duration = Math.max(0.3, opts.duration ?? 1.4);
    if (opts.onBeat && this.playing) {
      this.pending = { index, duration, since: this.time };
      return MODES[index].name;
    }
    this.pending = null;
    this.beginMorph(index, opts.morph ?? true, duration);
    return this.modeName;
  }

  update(
    dt: number,
    freq: number[] | null,
    playing: boolean,
    wave: number[] | null = null,
    left: number[] | null = null,
    right: number[] | null = null,
  ) {
    this.dt = Math.max(0.001, Math.min(0.2, dt));
    this.playing = playing;
    this.wave = wave;
    this.leftCh = left;
    this.rightCh = right;
    this.time += this.dt;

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

    // Beat: an energy spike above the recent average.
    this.energyHistory.push(this.bands.energy);
    if (this.energyHistory.length > 43) this.energyHistory.shift();
    const energyAvg =
      this.energyHistory.reduce((sum, value) => sum + value, 0) /
      Math.max(1, this.energyHistory.length);
    if (
      this.bands.energy > Math.max(0.045, energyAvg * 1.28) &&
      this.time - this.lastBeat > 0.18
    ) {
      this.beat = 1;
      this.lastBeat = this.time;
    }
    this.beat = Math.max(0, this.beat - this.dt * 3.2);

    if (this.pending) {
      // Land a drop on a beat, but don't wait forever in quiet passages.
      if (this.beat > 0.55 || this.time - this.pending.since > 1.2 || !this.playing) {
        const next = this.pending;
        this.pending = null;
        this.beginMorph(next.index, true, next.duration);
      }
    }
    if (this.transition < 1) {
      this.transition = Math.min(1, this.transition + this.dt / this.morphSec);
      if (this.transition >= 1) this.fromIndex = null;
    }
  }

  draw(cv: Canvas, x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;

    this.art.draw(cv, x, y, w, h);
    this.refreshPalette();
    if (h < 5) return;

    const incoming = this.renderMode(this.modeIndex, w, h, 0);
    let layer = incoming;
    if (this.transition < 1 && this.fromIndex !== null) {
      const outgoing = this.renderMode(this.fromIndex, w, h, 1);
      layer = this.blendLayers(outgoing, incoming, smoothstep(this.transition), w, h);
    }

    const { bandH, bandTop } = this.modeGeometry(this.modeIndex, w, h);
    const pointer = this.pointerInBand(w, h, bandTop);
    this.updateVoxels(w, h, 0, pointer);
    this.drawVoxels(cv, layer, x, y, w, h, 0);
  }

  /** Reset transient motion (used when switching to a new track or mode). */
  reset() {
    this.clearMotion();
    this.fromIndex = null;
    this.transition = 1;
    this.pending = null;
  }

  private beginMorph(index: number, morph: boolean, duration: number) {
    if (index === this.modeIndex && this.fromIndex === null) return;
    this.pending = null;
    this.resetModeState(index);
    if (!morph) {
      this.modeIndex = index;
      this.fromIndex = null;
      this.transition = 1;
      this.clearMotion();
      return;
    }
    // A switch during an existing fade starts from what is currently on screen.
    this.fromIndex = this.modeIndex === index ? null : this.modeIndex;
    this.modeIndex = index;
    this.transition = this.fromIndex === null ? 1 : 0;
    this.morphSec = Math.max(0.3, duration);
    this.mask = new Float32Array(0);
  }

  /** Clear only the incoming mode's transient state, so the outgoing keeps moving. */
  private resetModeState(index: number) {
    switch (MODES[index].id) {
      case 'dots':
        this.dots = [];
        this.spawnAcc = 0;
        break;
      case 'scope':
        this.scopeDots = null;
        this.scopeY = new Float32Array(0);
        break;
      case 'radial':
        this.radialDots = null;
        this.radialR = new Float32Array(0);
        this.radialTarget = new Float32Array(0);
        break;
      case 'flow':
        this.flow = [];
        break;
      case 'orbit':
        this.orbits = [];
        this.orbitR = new Float32Array(0);
        break;
      case 'rain':
        this.rain = [];
        this.rainW = 0;
        break;
      case 'lissajous':
        this.lissX = new Float32Array(0);
        this.lissY = new Float32Array(0);
        break;
      default:
        break;
    }
  }

  private modeGeometry(index: number, w: number, h: number) {
    const mode = MODES[index];
    const full = 'full' in mode && mode.full;
    const bandH = full ? h : Math.max(3, Math.min(12, Math.round(h * 0.3), h - 1));
    return { full, bandH, bandTop: full ? 0 : h - bandH };
  }

  private scratchBand(slot: 0 | 1, w: number, h: number): Canvas {
    let cv = this.bandCanvases[slot];
    if (!cv || cv.w !== w || cv.h !== h) {
      cv = new Canvas(w, h);
      this.bandCanvases[slot] = cv;
    }
    return cv;
  }

  private scratchStage(slot: 0 | 1, w: number, h: number): Canvas {
    let cv = this.stageCanvases[slot];
    if (!cv || cv.w !== w || cv.h !== h) {
      cv = new Canvas(w, h);
      this.stageCanvases[slot] = cv;
    }
    return cv;
  }

  /**
   * Paint one mode into a full-stage canvas. Band modes are drawn into their
   * usual strip and copied to the bottom; full modes already fill the stage.
   */
  private renderMode(index: number, w: number, h: number, slot: 0 | 1): Canvas {
    const { full, bandH, bandTop } = this.modeGeometry(index, w, h);
    const band = this.scratchBand(slot, w, bandH);
    band.clear();
    switch (MODES[index].id) {
      case 'bars':
        this.drawBars(band, w, bandH);
        break;
      case 'mirror':
        this.drawMirror(band, w, bandH);
        break;
      case 'dots':
        this.drawDots(band, w, bandH);
        break;
      case 'scope':
        this.drawScope(band, w, bandH);
        break;
      case 'radial':
        this.drawRadial(band, w, bandH);
        break;
      case 'flow':
        this.drawFlow(band, w, bandH);
        break;
      case 'orbit':
        this.drawOrbit(band, w, bandH);
        break;
      case 'rain':
        this.drawRain(band, w, bandH);
        break;
      case 'lissajous':
        this.drawLissajous(band, w, bandH);
        break;
    }
    if (full) return band;

    const stage = this.scratchStage(slot, w, h);
    stage.clear();
    for (let row = 0; row < bandH; row++) {
      const src = row * w;
      const dst = (bandTop + row) * w;
      for (let col = 0; col < w; col++) {
        stage.cells[dst + col] = band.cells[src + col];
      }
    }
    return stage;
  }

  /** Cross-fade two rendered modes into one stage layer. */
  private blendLayers(a: Canvas, b: Canvas, t: number, w: number, h: number): Canvas {
    if (!this.mixCanvas || this.mixCanvas.w !== w || this.mixCanvas.h !== h) {
      this.mixCanvas = new Canvas(w, h);
    }
    const out = this.mixCanvas;
    out.clear();
    const mask = this.dissolveMask(w, h);
    const n = w * h;
    for (let i = 0; i < n; i++) {
      const ca = a.cells[i];
      const cb = b.cells[i];
      const aCh = ca?.ch ?? ' ';
      const bCh = cb?.ch ?? ' ';
      const aEmpty = aCh === ' ' || aCh === '';
      const bEmpty = bCh === ' ' || bCh === '';
      if (aEmpty && bEmpty) continue;
      const pickB = mask[i] < t;

      // Braille is a bitmask, so the two patterns can grow into each other
      // instead of one replacing the other cell by cell.
      if (!aEmpty && !bEmpty && isBraille(aCh) && isBraille(bCh)) {
        const ch = String.fromCharCode(
          0x2800 |
            ((aCh.charCodeAt(0) - 0x2800) | (bCh.charCodeAt(0) - 0x2800)),
        );
        const base = pickB ? cb : ca;
        const fg =
          ca.style?.fg && cb.style?.fg
            ? lerpHex(ca.style.fg, cb.style.fg, t)
            : base.style?.fg;
        out.cells[i] = { ch, style: fg ? { ...base.style, fg } : base.style };
        continue;
      }

      const cell = pickB ? cb : ca;
      if (!cell || cell.ch === ' ' || cell.ch === '') continue;
      let style = cell.style;
      if (!aEmpty && !bEmpty && ca.style?.fg && cb.style?.fg) {
        style = { ...style, fg: lerpHex(ca.style.fg, cb.style.fg, t) };
      }
      out.cells[i] = { ch: cell.ch, style };
    }
    return out;
  }

  /** Stable per-cell noise, biased so the incoming mode rises from the bottom. */
  private dissolveMask(w: number, h: number): Float32Array {
    if (this.mask.length !== w * h) {
      this.mask = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const raw = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
          const noise = raw - Math.floor(raw);
          const rise = 1 - y / Math.max(1, h - 1);
          this.mask[y * w + x] = noise * 0.8 + rise * 0.2;
        }
      }
    }
    return this.mask;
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

  /**
   * Shared braille grid for particle overlays. Braille (rather than cell
   * glyphs) lets `drawVoxels` merge the effect with the artwork underneath
   * instead of punching black holes through it.
   */
  private overlay(w: number, h: number): Dots {
    if (!this.overlayDots || this.overlayDots.cols !== w || this.overlayDots.rows !== h) {
      this.overlayDots = new Dots(w, h);
    }
    this.overlayDots.clear();
    return this.overlayDots;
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
      const level = Math.min(
        h,
        Math.pow(clamp01(raw), 1.35) * h * (1 + this.beat * 0.22),
      );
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
      const level = Math.min(
        h,
        Math.pow(clamp01(raw), 1.35) * h * (1 + this.beat * 0.22),
      );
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
    const dots = this.overlay(w, h);
    for (const dot of this.dots) {
      const style = { fg: dot.color, dim: dot.life < dot.max * 0.35 };
      dots.disc(dot.x * 2, dot.y * 4, 0.8, style);
    }
    dots.drawTo(cv, 0, 0);
  }

  private updateDots(w: number, h: number) {
    const rate =
      (this.playing ? 3 : 0.8) + this.bands.energy * 28 + this.bands.bass * 10 + this.beat * 16;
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

  /** Normalized spectrum level at position `t` (0..1), interpolated between bins. */
  private levelAt(gain: number, t: number, bins = 64): number {
    const x = clamp01(t) * (bins - 1);
    const i = Math.min(bins - 1, Math.floor(x));
    const j = Math.min(bins - 1, i + 1);
    const f = x - i;
    const a = this.smooth[i] ?? 0;
    const b = this.smooth[j] ?? 0;
    return clamp01((a + (b - a) * f) * gain);
  }

  /** Near-white highlight tinted by the cover palette: high contrast on art. */
  private scopeColor(): string {
    return lerpHex(this.palette.bright, '#ffffff', 0.55);
  }

  private drawScope(cv: Canvas, w: number, h: number) {
    const mid = (h - 1) / 2;
    if (!this.scopeDots || this.scopeDots.cols !== w || this.scopeDots.rows !== h) {
      this.scopeDots = new Dots(w, h);
      this.scopeY = new Float32Array(w);
      this.scopeY.fill(mid);
    }

    const dots = this.scopeDots;
    dots.clear();

    const midDot = mid * 4 + 2;
    const wave = this.wave;
    if (!wave || wave.length < 2) {
      dots.line(0, midDot, (w - 1) * 2, midDot);
      dots.drawTo(cv, 0, 0, { fg: this.scopeColor(), bold: true });
      return;
    }

    const smoothAt = (index: number) => {
      const a = wave[Math.max(0, index - 1)] ?? 128;
      const b = wave[Math.min(wave.length - 1, index)] ?? 128;
      const c = wave[Math.min(wave.length - 1, index + 1)] ?? 128;
      return (a + 2 * b + c) / 4;
    };
    const k = Math.min(0.6, Math.max(0.15, this.dt * 6));
    const gain = (mid - 0.25) * (0.92 + this.beat * 0.08);
    let prevX = 1;
    let prevY = midDot;

    for (let x = 0; x < w; x++) {
      const position = (x / Math.max(1, w - 1)) * (wave.length - 1);
      const index = Math.floor(position);
      const next = Math.min(wave.length - 1, index + 1);
      const fraction = position - index;
      const sample = smoothAt(index) * (1 - fraction) + smoothAt(next) * fraction;
      const value = (sample - 128) / 128;
      const target = Math.max(0, Math.min(h - 1, mid - value * gain));
      this.scopeY[x] += (target - this.scopeY[x]) * k;

      const dx = x * 2 + 1;
      const dy = this.scopeY[x] * 4 + 2;
      dots.line(prevX, prevY, dx, dy);
      prevX = dx;
      prevY = dy;
    }

    dots.drawTo(cv, 0, 0, { fg: this.scopeColor(), bold: true });
  }

  private radialColor(): string {
    return lerpHex(this.palette.bright, '#ffffff', 0.7);
  }

  private drawRadial(cv: Canvas, w: number, h: number) {
    const cx = (w - 1) / 2;
    const cy = (h - 1) / 2;
    const base = Math.min(w * 0.34, h * 0.6);
    const amplitude = base * 0.55;
    const points = Math.max(96, Math.min(360, Math.round(w * 2.4)));

    if (
      !this.radialDots ||
      this.radialDots.cols !== w ||
      this.radialDots.rows !== h ||
      this.radialR.length !== points
    ) {
      this.radialDots = new Dots(w, h);
      this.radialR = new Float32Array(points);
      this.radialR.fill(base);
      this.radialTarget = new Float32Array(points);
    }

    const dots = this.radialDots;
    dots.clear();
    const bins = 64;
    const gain = this.gain(bins);
    const k = Math.min(0.5, Math.max(0.12, this.dt * 5));

    // Smooth the ring spatially first so 64 FFT bins become a flowing curve
    // instead of 64 visible flats.
    for (let i = 0; i < points; i++) {
      const level = this.levelAt(gain, i / points, bins);
      this.radialTarget[i] = base + Math.pow(level, 0.85) * amplitude;
    }
    for (let i = 0; i < points; i++) {
      const prev = this.radialTarget[(i - 1 + points) % points];
      const next = this.radialTarget[(i + 1) % points];
      this.radialTarget[i] =
        prev * 0.25 + this.radialTarget[i] * 0.5 + next * 0.25;
    }

    let firstX = 0;
    let firstY = 0;
    let prevX = 0;
    let prevY = 0;

    for (let i = 0; i < points; i++) {
      const angle = (i / points) * Math.PI * 2;
      const target = this.radialTarget[i] + this.beat * base * 0.05;
      this.radialR[i] += (target - this.radialR[i]) * k;

      const x = cx + Math.cos(angle) * this.radialR[i];
      const y = cy + Math.sin(angle) * this.radialR[i] * 0.5;
      const dx = x * 2 + 1;
      const dy = y * 4 + 2;
      if (i === 0) {
        firstX = dx;
        firstY = dy;
      } else {
        dots.line(prevX, prevY, dx, dy);
      }
      prevX = dx;
      prevY = dy;
    }

    dots.line(prevX, prevY, firstX, firstY);
    dots.drawTo(cv, 0, 0, { fg: this.radialColor(), bold: true });
  }

  private drawFlow(cv: Canvas, w: number, h: number) {
    if (this.flow.length !== 90) {
      this.flow = Array.from({ length: 90 }, () => ({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 2,
        vy: (Math.random() - 0.5) * 2,
      }));
    }

    const dots = this.overlay(w, h);
    const force = 2 + this.bands.energy * 22 + this.beat * 6;
    for (const p of this.flow) {
      const angle =
        Math.sin(p.y * 0.18 + this.time * 0.7) +
        Math.cos(p.x * 0.11 - this.time * 0.5) +
        (this.bands.mid - 0.2) * 2;
      p.vx += Math.cos(angle) * force * this.dt * 0.3;
      p.vy += Math.sin(angle) * force * this.dt * 0.3;
      p.vx *= Math.pow(0.95, this.dt * 60);
      p.vy *= Math.pow(0.95, this.dt * 60);
      p.x += p.vx * this.dt * 1.5;
      p.y += p.vy * this.dt * 1.5;
      p.x = ((p.x % w) + w) % w;
      p.y = ((p.y % h) + h) % h;

      const speed = Math.hypot(p.vx, p.vy);
      const x = p.x * 2;
      const y = p.y * 4;
      dots.set(x, y, {
        fg: speed > 2.5 ? this.palette.bright : this.palette.primary,
        dim: speed < 0.8,
      });
      // A faint sub-dot behind fast particles reads as a short motion trail.
      if (speed > 1.6) {
        dots.set(x - p.vx * 0.6, y - p.vy * 1.2, {
          fg: this.palette.dim,
          dim: true,
        });
      }
    }
    dots.drawTo(cv, 0, 0);
  }

  private drawOrbit(cv: Canvas, w: number, h: number) {
    if (!this.orbits.length) {
      this.orbits = [0.22, 0.32, 0.42, 0.52, 0.62, 0.72].map((r, i) => ({
        r,
        phase: Math.random() * Math.PI * 2,
        speed: 0.25 + i * 0.08,
        bin: 4 + i * 8,
      }));
      this.orbitR = new Float32Array(this.orbits.length);
      this.orbitR.fill(Number.NaN);
    }
    if (this.orbitR.length !== this.orbits.length) {
      this.orbitR = new Float32Array(this.orbits.length);
      this.orbitR.fill(Number.NaN);
    }

    const cx = (w * 2 - 1) / 2;
    const cy = (h * 4 - 1) / 2;
    const radius = Math.min(w * 0.46, h * 0.95) * 2;
    const dots = this.overlay(w, h);
    const k = Math.min(0.5, Math.max(0.1, this.dt * 4));

    for (let o = 0; o < this.orbits.length; o++) {
      const orbit = this.orbits[o];
      orbit.phase += orbit.speed * this.dt * (0.5 + this.bands.energy * 2 + this.beat * 0.2);
      const level = clamp01((this.smooth[orbit.bin] ?? 0) / 255) * 2;
      const target = radius * (orbit.r + level * 0.05 + this.beat * 0.02);
      const prev = this.orbitR[o];
      const r = Number.isNaN(prev) ? target : prev + (target - prev) * k;
      this.orbitR[o] = r;

      dots.arc(cx, cy, r, 0, Math.PI * 2, {
        fg: this.palette.dim,
        dim: true,
      });
      for (let i = 0; i < 3; i++) {
        const angle = orbit.phase + (i * Math.PI * 2) / 3;
        dots.disc(cx + Math.cos(angle) * r, cy + Math.sin(angle) * r, i === 0 ? 1.3 : 0.7, {
          fg: i === 0 ? this.palette.bright : this.palette.primary,
          dim: i > 0,
        });
      }
    }
    dots.drawTo(cv, 0, 0);
  }

  private drawRain(cv: Canvas, w: number, h: number) {
    if (!this.rain.length || this.rainW !== w) {
      this.rainW = w;
      this.rain = [];
      const columns = Math.max(8, Math.floor(w / 2));
      for (let i = 0; i < columns; i++) {
        this.rain.push({
          x: Math.floor(((i + 0.5) * w) / columns),
          y: Math.random() * h,
          speed: 1 + Math.random() * 2,
          bin: 0,
          ch: '·',
        });
      }
    }

    const bins = Math.min(64, this.smooth.length);
    const dots = this.overlay(w, h);
    const k = Math.min(0.6, Math.max(0.1, this.dt * 6));
    for (const drop of this.rain) {
      const t = drop.x / Math.max(1, w - 1);
      drop.bin = Math.min(bins - 1, Math.floor(t * (bins - 1)));
      const level = clamp01((this.smooth[drop.bin] ?? 0) / 255) * 2;
      const target = 2 + level * 14 + this.beat * 3;
      drop.speed += (target - drop.speed) * k;
      drop.y += drop.speed * this.dt;
      if (drop.y > h) drop.y = -Math.random() * h * 0.5;

      const head = Math.round(drop.y);
      for (let i = 0; i < 6; i++) {
        const y = head - i;
        if (y < 0 || y >= h) continue;
        dots.set(drop.x * 2, y * 4 + 2, {
          fg: lerpHex(
            this.palette.dim,
            this.palette.bright,
            clamp01(level * (1 - i / 6)),
          ),
          dim: i > 0,
        });
      }
      if (head >= 0 && head < h) {
        dots.disc(drop.x * 2, head * 4 + 2, level > 0.3 ? 0.8 : 0.4, {
          fg: lerpHex(this.palette.dim, this.palette.bright, clamp01(level)),
        });
      }
    }
    dots.drawTo(cv, 0, 0);
  }

  private drawLissajous(cv: Canvas, w: number, h: number) {
    const plotH = Math.max(6, Math.min(h - 2, 30));
    const plotW = Math.max(8, Math.min(w - 2, plotH * 2));
    const x0 = Math.floor((w - plotW) / 2);
    const y0 = Math.floor((h - plotH) / 2);
    const dots = this.overlay(w, h);
    const faint = { fg: this.palette.dim, dim: true };

    const bx0 = x0 * 2;
    const bx1 = (x0 + plotW - 1) * 2 + 1;
    const by0 = y0 * 4;
    const by1 = (y0 + plotH - 1) * 4 + 3;
    dots.line(bx0, by0, bx1, by0, faint);
    dots.line(bx0, by1, bx1, by1, faint);
    dots.line(bx0, by0, bx0, by1, faint);
    dots.line(bx1, by0, bx1, by1, faint);

    const left = this.leftCh ?? this.wave;
    const right = this.rightCh ?? this.wave;
    const cx = (x0 + plotW / 2) * 2;
    const cy = (y0 + plotH / 2) * 4;
    if (!left || !right || left.length < 2) {
      dots.set(cx, cy, { fg: this.palette.bright });
      dots.drawTo(cv, 0, 0);
      return;
    }

    const count = Math.min(left.length, right.length);
    const sx = (plotW / 2) * 0.85 * 2;
    const sy = (plotH / 2) * 0.85 * 4;
    const ease = Math.min(0.55, Math.max(0.12, this.dt * 6));
    if (this.lissX.length !== count) {
      this.lissX = new Float32Array(count);
      this.lissY = new Float32Array(count);
      this.lissX.fill(Number.NaN);
      this.lissY.fill(Number.NaN);
    }

    let px: number | null = null;
    let py: number | null = null;
    for (let i = 0; i < count; i++) {
      const l = ((left[i] ?? 128) - 128) / 128;
      const r = ((right[i] ?? 128) - 128) / 128;
      const tx = cx + l * sx;
      const ty = cy - r * sy;
      if (Number.isNaN(this.lissX[i])) {
        this.lissX[i] = tx;
        this.lissY[i] = ty;
      } else {
        this.lissX[i] += (tx - this.lissX[i]) * ease;
        this.lissY[i] += (ty - this.lissY[i]) * ease;
      }
      const x = this.lissX[i];
      const y = this.lissY[i];
      if (px !== null && py !== null) {
        dots.line(px, py, x, y, { fg: this.palette.primary, dim: true });
      }
      px = x;
      py = y;
    }

    if (px !== null && py !== null) {
      dots.disc(px, py, 0.8, { fg: this.palette.bright });
    }
    dots.drawTo(cv, 0, 0);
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

        // Braille overlays keep the artwork's dots instead of punching a
        // black cell through it. Blend the line colour with the art colour so
        // dense art cells do not flash as solid line-coloured blocks.
        const art = cv.cells[sy * cv.w + sx];
        const artCh = art?.ch;
        if (isBraille(cell.ch) && isBraille(artCh)) {
          const ch = String.fromCharCode(
            0x2800 |
              ((artCh.charCodeAt(0) - 0x2800) |
                (cell.ch.charCodeAt(0) - 0x2800)),
          );
          const line = cell.style?.fg;
          const base = art?.style?.fg;
          const style =
            line && base
              ? { ...cell.style, fg: lerpHex(base, line, 0.82) }
              : cell.style;
          cv.set(sx, sy, ch, style);
        } else {
          cv.set(sx, sy, cell.ch, cell.style);
        }
      }
    }
  }
}

function isBraille(ch: string | undefined): ch is string {
  if (!ch || ch.length !== 1) return false;
  const code = ch.charCodeAt(0);
  return code >= 0x2800 && code <= 0x28ff;
}
