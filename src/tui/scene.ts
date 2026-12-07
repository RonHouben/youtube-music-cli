/** The "smoky jazz club" visualizer: a spinning record, spectrum, wave, smoke and notes. */
import { Canvas } from './canvas.js';
import { Dots } from './braille.js';
import { lerpHex, type Style } from './term.js';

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

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
}

interface Note {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  ch: string;
}

const BLOCKS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
const SMOKE = ['·', '.', '░', '▒'];
const NOTES = ['♪', '♫', '♩', '♬'];

function style(fg: string, extra: Partial<Style> = {}): Style {
  return { fg, ...extra };
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

export class Visualizer {
  bands: Bands = { bass: 0, mid: 0, treble: 0, energy: 0 };

  private time = 0;
  private dt = 1 / 12;
  private angle = 0;
  private smooth = new Float32Array(128);
  private peaks = new Float32Array(0);
  private particles: Particle[] = [];
  private notes: Note[] = [];
  private spawnAcc = 0;
  private lastNote = -10;
  private prevBass = 0;
  private w = 0;
  private h = 0;
  private barH = 0;

  update(dt: number, freq: number[] | null, playing: boolean) {
    this.dt = Math.max(0.001, Math.min(0.2, dt));
    this.time += this.dt;
    this.angle += this.dt * (playing ? 1.35 : 0.22);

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

    if (this.w > 0) this.advanceParticles();
    this.spawn();

    const beat = this.bands.bass > 0.48 && this.bands.bass > this.prevBass + 0.04;
    if (beat && this.time - this.lastNote > 0.75 && this.w > 8) {
      this.lastNote = this.time;
      this.notes.push({
        x: this.w * (0.2 + Math.random() * 0.6),
        y: this.h - this.barH - 1,
        vx: (Math.random() - 0.5) * 0.5,
        vy: -0.5 - Math.random() * 0.35,
        life: 4.5,
        max: 4.5,
        ch: NOTES[Math.floor(Math.random() * NOTES.length)],
      });
    }
    this.prevBass = this.bands.bass;
  }

  private spawn() {
    if (this.w <= 0 || this.h <= 0) return;
    const rate = 2 + 26 * this.bands.energy;
    this.spawnAcc += rate * this.dt;
    while (this.spawnAcc >= 1 && this.particles.length < 110) {
      this.spawnAcc -= 1;
      const life = 4 + Math.random() * 5;
      this.particles.push({
        x: Math.random() * this.w,
        y: this.h - this.barH - 1 - Math.random() * 2,
        vx: (Math.random() - 0.5) * 0.25,
        vy: -(0.25 + Math.random() * 0.65),
        life,
        max: life,
      });
    }
    if (this.spawnAcc > 1) this.spawnAcc = 1;
  }

  private advanceParticles() {
    const keep: Particle[] = [];
    for (const p of this.particles) {
      p.life -= this.dt;
      if (p.life <= 0) continue;
      p.x += (p.vx + Math.sin(this.time * 0.9 + p.max) * 0.18) * this.dt;
      p.y += p.vy * this.dt;
      if (p.y < 0 || p.x < 0 || p.x >= this.w) continue;
      keep.push(p);
    }
    this.particles = keep;

    const notes: Note[] = [];
    for (const n of this.notes) {
      n.life -= this.dt;
      if (n.life <= 0) continue;
      n.x += (n.vx + Math.sin(this.time * 1.2 + n.max) * 0.25) * this.dt;
      n.y += n.vy * this.dt;
      if (n.y < 0 || n.x < 0 || n.x >= this.w) continue;
      notes.push(n);
    }
    this.notes = notes;
  }

  draw(cv: Canvas, x: number, y: number, w: number, h: number) {
    if (w <= 0 || h <= 0) return;
    this.w = w;
    this.h = h;
    if (this.peaks.length !== w) this.peaks = new Float32Array(w);

    this.barH = Math.max(3, Math.min(Math.round(h * 0.22), Math.floor(h / 2)));
    const stageH = h - this.barH;

    if (stageH >= 5) this.drawWave(cv, x, y, w, stageH);
    if (stageH >= 5) this.drawRecord(cv, x, y, w, stageH);
    this.drawBars(cv, x, y, w, h);
    this.drawMotes(cv, x, y);
  }

  private drawWave(cv: Canvas, x: number, y: number, w: number, h: number) {
    const dots = new Dots(w, h);
    const cy = h * 4 * 0.74;
    const amp = 1.5 + this.bands.treble * 7 + this.bands.bass * 2;
    const phase = this.time * 1.6;
    const energy = this.bands.energy;
    const radius = Math.min(w * 2, h * 4) * 0.33;
    const rcx = w;
    const rcy = h * 4 * 0.5;
    const keepOut = (px: number, py: number) =>
      Math.hypot(px - rcx, py - rcy) < radius * 1.02;

    let prev: [number, number] | null = null;
    for (let dx = 0; dx < dots.dw; dx += 1) {
      const drift = Math.sin(dx * 0.045 + phase) + Math.sin(dx * 0.013 - phase * 0.6) * 0.6;
      const dy = cy + drift * amp * (0.35 + energy * 0.65);
      if (prev && !keepOut(dx, dy) && !keepOut(prev[0], prev[1])) {
        dots.line(prev[0], prev[1], dx, dy);
      }
      prev = [dx, dy];
    }
    dots.drawTo(cv, x, y, style(THEME.violetDim, { dim: true }));
  }

  private drawRecord(cv: Canvas, x: number, y: number, w: number, h: number) {
    const radius = Math.min(w * 2, h * 4) * 0.33;
    if (radius < 4) return;
    const cx = w * 2 * 0.5;
    const cy = h * 4 * 0.5;

    const grooves = new Dots(w, h);
    const glow = new Dots(w, h);

    const step = Math.max(1.6, radius / 13);
    for (let r = radius * 0.4; r <= radius; r += step) {
      grooves.ring(cx, cy, r, 0.5);
    }
    grooves.disc(cx, cy, radius * 0.19);
    grooves.line(
      cx + Math.cos(this.angle + Math.PI) * radius * 0.28,
      cy + Math.sin(this.angle + Math.PI) * radius * 0.28,
      cx + Math.cos(this.angle + Math.PI) * radius * 0.95,
      cy + Math.sin(this.angle + Math.PI) * radius * 0.95,
    );

    glow.ring(cx, cy, radius, 0.8);
    glow.arc(cx, cy, radius * 0.82, this.angle - 0.5, this.angle + 0.5);
    glow.disc(cx, cy, Math.max(1, radius * 0.05));

    grooves.drawTo(cv, x, y, style(THEME.amberDim, { dim: true }));
    glow.drawTo(cv, x, y, style(THEME.amber, { dim: true }));
  }

  private drawBars(cv: Canvas, x: number, y: number, w: number, h: number) {
    const barH = this.barH;
    const bins = Math.min(this.smooth.length, 64);

    // Auto-gain so the whole width shows shape instead of dying past the mids.
    let loudest = 0.08;
    for (let i = 1; i < bins; i++) loudest = Math.max(loudest, this.smooth[i]);
    const gain = 1 / loudest;

    for (let c = 0; c < w; c++) {
      const t = w === 1 ? 0 : c / (w - 1);
      const bin = Math.min(bins - 2, Math.floor(Math.pow(t, 1.25) * (bins - 2)));
      const v = Math.min(1, Math.max(this.smooth[bin], this.smooth[bin + 1] * 0.8) * gain);
      const level = Math.pow(v, 1.4) * barH;
      this.peaks[c] = Math.max(this.peaks[c] - this.dt * 2.2, level);

      // A faint floor keeps the stage from looking broken when nothing plays.
      cv.set(x + c, y + h - 1, '▁', style(THEME.faint, { dim: true }));

      if (level < 0.06) continue;
      const full = Math.floor(level);
      const frac = level - full;
      for (let r = 0; r < full && r < barH; r++) {
        const color = lerpHex(THEME.ember, THEME.amberBright, r / Math.max(1, barH - 1));
        cv.set(x + c, y + h - 1 - r, '█', style(color));
      }
      if (full < barH && frac > 0.08) {
        const idx = Math.max(0, Math.min(BLOCKS.length - 1, Math.round(frac * BLOCKS.length) - 1));
        const color = lerpHex(THEME.ember, THEME.amberBright, full / Math.max(1, barH - 1));
        cv.set(x + c, y + h - 1 - full, BLOCKS[idx], style(color));
      }

      const peak = Math.round(this.peaks[c]);
      if (peak > full + 1 && peak < barH) {
        cv.set(x + c, y + h - 1 - peak, '▔', style(THEME.amberBright, { dim: true }));
      }
    }
  }

  private drawMotes(cv: Canvas, x: number, y: number) {
    for (const p of this.particles) {
      const age = 1 - p.life / p.max;
      const ch = SMOKE[Math.min(SMOKE.length - 1, Math.floor(age * SMOKE.length))];
      cv.set(x + Math.round(p.x), y + Math.round(p.y), ch, style(THEME.smoke, { dim: true }));
    }
    for (const n of this.notes) {
      const color = Math.floor(n.max * 10 + n.x) % 2 === 0 ? THEME.violet : THEME.amber;
      cv.set(x + Math.round(n.x), y + Math.round(n.y), n.ch, style(color, { dim: true }));
    }
  }

  /** Reset transient motion (used when switching to a new track). */
  reset() {
    this.particles = [];
    this.notes = [];
    this.peaks.fill(0);
  }
}
