/** Section features and the policy that picks a visualizer for the current song. */
import { MODES, type Bands, type VisualizerMode } from './scene.js';
import type { ArtGrid } from './art.js';
import { parseHex } from './term.js';

export type VisualizerChoice = VisualizerMode | 'auto';

/** Modes auto-picking may choose: the artwork stays visible behind all of them. */
export const AUTO_MODES: VisualizerMode[] = ['dots', 'scope', 'flow', 'mirror', 'bars'];

export const VISUALIZER_CHOICES: VisualizerChoice[] = [
  'auto',
  ...MODES.map((mode) => mode.id),
];

export function parseVisualizerChoice(value: string): VisualizerChoice | null {
  const id = value.trim().toLowerCase();
  return (VISUALIZER_CHOICES as string[]).includes(id) ? (id as VisualizerChoice) : null;
}

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

/** Medium-term description of what the current passage sounds like. */
export interface TrackFeatures {
  /** Seconds of audio seen for this track. */
  seconds: number;
  /** Medium-window mean energy, 0..1. */
  energy: number;
  /** Medium energy relative to the track's own baseline, roughly 0..2. */
  relativeEnergy: number;
  bass: number;
  mid: number;
  treble: number;
  /** Treble share of the spectrum, 0..1. */
  brightness: number;
  /** How much the energy moves inside the medium window, 0..1. */
  dynamics: number;
  /** Detected beats per second over the last few seconds. */
  beatRate: number;
}

export type SectionState =
  | 'calm'
  | 'sustain'
  | 'drift'
  | 'groove'
  | 'drive'
  | 'bright';

export type TrackFamily = 'dark' | 'warm' | 'bright';

/**
 * Three time scales: the medium window describes the passage, the long one is
 * the track baseline so a quiet track can still have a loud section.
 */
const MED_TAU = 5;
const LONG_TAU = 35;
const BEAT_WINDOW = 8;
const READY_SEC = 10;

export class SectionTracker {
  private time = 0;
  private medEnergy = 0;
  private longEnergy = 0;
  private medBass = 0;
  private medMid = 0;
  private medTreble = 0;
  private variance = 0;
  private prevEnergy = 0;
  private beats: number[] = [];
  private lastBeatAt = -1;

  reset() {
    this.time = 0;
    this.medEnergy = 0;
    this.longEnergy = 0;
    this.medBass = 0;
    this.medMid = 0;
    this.medTreble = 0;
    this.variance = 0;
    this.prevEnergy = 0;
    this.beats = [];
    this.lastBeatAt = -1;
  }

  observe(bands: Bands, dt: number) {
    dt = Math.max(0, Math.min(0.5, dt));
    if (dt === 0) return;
    const energy = clamp01(bands.energy);
    if (this.time === 0) {
      // Seed every average from the first sample so a steady passage does not
      // look like a series of beats while the slow average catches up.
      this.time = dt;
      this.medEnergy = energy;
      this.longEnergy = energy;
      this.prevEnergy = energy;
      this.medBass = clamp01(bands.bass);
      this.medMid = clamp01(bands.mid);
      this.medTreble = clamp01(bands.treble);
      return;
    }
    this.time += dt;

    const previous = this.prevEnergy;
    this.prevEnergy = energy;

    const kMed = 1 - Math.exp(-dt / MED_TAU);
    const kLong = 1 - Math.exp(-dt / LONG_TAU);

    const deviation = energy - this.medEnergy;
    this.medEnergy += deviation * kMed;
    this.longEnergy += (energy - this.longEnergy) * kLong;
    this.variance += (deviation * deviation - this.variance) * kMed;

    this.medBass += (clamp01(bands.bass) - this.medBass) * kMed;
    this.medMid += (clamp01(bands.mid) - this.medMid) * kMed;
    this.medTreble += (clamp01(bands.treble) - this.medTreble) * kMed;

    // A beat is a sharp rise from one frame to the next; a steady loud passage
    // must not register one on every frame.
    if (
      energy > 0.06 &&
      energy - previous > 0.08 &&
      this.time - this.lastBeatAt > 0.22
    ) {
      this.beats.push(this.time);
      this.lastBeatAt = this.time;
    }
    while (this.beats.length && this.time - this.beats[0] > BEAT_WINDOW) {
      this.beats.shift();
    }
  }

  get ready(): boolean {
    return this.time >= READY_SEC;
  }

  get seconds(): number {
    return this.time;
  }

  private beatWindow(): number {
    return Math.max(2, Math.min(BEAT_WINDOW, this.time));
  }

  private get brightness(): number {
    const total = this.medBass + this.medMid + this.medTreble;
    return total > 0.02 ? this.medTreble / total : 0;
  }

  snapshot(): TrackFeatures {
    return {
      seconds: this.time,
      energy: this.medEnergy,
      relativeEnergy: this.medEnergy / Math.max(0.1, this.longEnergy),
      bass: this.medBass,
      mid: this.medMid,
      treble: this.medTreble,
      brightness: this.brightness,
      dynamics: clamp01(Math.sqrt(this.variance) * 3.5),
      beatRate: this.beats.length / this.beatWindow(),
    };
  }
}

/** Genre-family prior, locked once the track has shown enough of itself. */
export function classifyFamily(features: TrackFeatures): TrackFamily {
  if (features.brightness >= 0.42 && features.energy >= 0.22) return 'bright';
  if (features.brightness <= 0.3 && features.energy < 0.35) return 'dark';
  return 'warm';
}

/** Which passage the last few bars feel like. */
export function classifySection(features: TrackFeatures): SectionState {
  const loud =
    features.relativeEnergy >= 1.15 || features.energy >= 0.5;
  const quiet = features.energy <= 0.3;
  const dense = features.beatRate >= 1.5;

  if (loud && features.brightness >= 0.42 && dense) return 'bright';
  if (loud && dense) return 'drive';
  if (loud) return 'groove';
  if (quiet && features.energy < 0.18) return 'calm';
  if (quiet && features.dynamics <= 0.16) return 'sustain';
  return 'drift';
}

const MODE_TABLE: Record<TrackFamily, Record<SectionState, VisualizerMode>> = {
  warm: {
    calm: 'dots',
    sustain: 'scope',
    drift: 'flow',
    groove: 'mirror',
    drive: 'bars',
    bright: 'bars',
  },
  dark: {
    calm: 'dots',
    sustain: 'flow',
    drift: 'flow',
    groove: 'scope',
    drive: 'mirror',
    bright: 'bars',
  },
  bright: {
    calm: 'dots',
    sustain: 'scope',
    drift: 'mirror',
    groove: 'mirror',
    drive: 'bars',
    bright: 'bars',
  },
};

export function chooseMode(
  state: SectionState,
  family: TrackFamily,
): VisualizerMode {
  return MODE_TABLE[family][state];
}

/**
 * Cold-start guess from the cover: bright/saturated covers open with bars,
 * dark covers with dots, and neutral ones with the oscilloscope. Audio replaces
 * this as soon as the section tracker is ready.
 */
export function artPrior(grid: ArtGrid | null): VisualizerMode {
  if (!grid || !grid.cells.length) return 'mirror';
  let luminance = 0;
  let saturation = 0;
  let seen = 0;
  const step = Math.max(1, Math.floor(grid.cells.length / 500));
  for (let i = 0; i < grid.cells.length; i += step) {
    const cell = grid.cells[i];
    if (!cell?.ch || cell.ch === ' ') continue;
    const [r, g, b] = parseHex(cell.fg);
    const rf = r / 255;
    const gf = g / 255;
    const bf = b / 255;
    const max = Math.max(rf, gf, bf);
    const min = Math.min(rf, gf, bf);
    luminance += 0.299 * rf + 0.587 * gf + 0.114 * bf;
    saturation += max > 0 ? (max - min) / max : 0;
    seen++;
  }
  if (!seen) return 'mirror';
  luminance /= seen;
  saturation /= seen;
  if (luminance >= 0.6 && saturation >= 0.3) return 'bars';
  if (luminance <= 0.3) return 'dots';
  if (saturation <= 0.2) return 'scope';
  return 'mirror';
}

export interface VisContext {
  /** Playback position within the track, in seconds. */
  position: number;
  /** Track length, or null when unknown. */
  duration: number | null;
}

export interface VisDecision {
  mode: VisualizerMode;
  state: SectionState;
  /** Morph length, short for a drop and slow for a receding section. */
  duration: number;
  /** Start on the next detected beat (drops and other fast transitions). */
  onBeat: boolean;
  reason: 'cold' | 'section';
}

const CONFIRM_RISE_SEC = 1.5;
const CONFIRM_FALL_SEC = 4;
const DWELL_SEC = 20;
const FIRST_DWELL_SEC = 6;
const END_GUARD_SEC = 20;

const ENERGY_RANK: Record<SectionState, number> = {
  calm: 0,
  sustain: 0,
  drift: 1,
  groove: 2,
  drive: 3,
  bright: 3,
};

export class VisualDirector {
  private readonly tracker = new SectionTracker();
  private current: VisualizerMode = 'mirror';
  private committed: SectionState | null = null;
  private candidate: SectionState | null = null;
  private candidateSince = 0;
  private candidateRise = false;
  private lastSwitchAt = 0;
  private switches = 0;
  private family: TrackFamily | null = null;

  reset(cold: VisualizerMode, now: number) {
    this.tracker.reset();
    this.current = cold;
    this.committed = null;
    this.candidate = null;
    this.candidateSince = now;
    this.candidateRise = false;
    this.lastSwitchAt = now;
    this.switches = 0;
    this.family = null;
  }

  observe(bands: Bands, dt: number) {
    this.tracker.observe(bands, dt);
  }

  /** True once audio has replaced the cover-based guess. */
  get decided(): boolean {
    return this.committed !== null;
  }

  get mode(): VisualizerMode {
    return this.current;
  }

  get features(): TrackFeatures {
    return this.tracker.snapshot();
  }

  get state(): SectionState | null {
    return this.committed;
  }

  /** Replace the cold-start mode while audio still has nothing to say. */
  updateCold(mode: VisualizerMode) {
    if (!this.decided) this.current = mode;
  }

  /** Re-enable auto without immediately yanking the visualizer. */
  resume(mode: VisualizerMode, now: number) {
    this.current = mode;
    this.candidate = null;
    this.lastSwitchAt = now;
    if (this.tracker.ready) this.committed = classifySection(this.features);
  }

  decide(now: number, ctx: VisContext): VisDecision | null {
    if (!this.tracker.ready) return null;
    // Leave the last stretch alone: a switch there would only be a distraction.
    if (ctx.duration !== null && ctx.position > ctx.duration - END_GUARD_SEC) {
      return null;
    }
    const features = this.features;
    if (!this.family) this.family = classifyFamily(features);
    const state = classifySection(features);

    if (this.committed === null) {
      this.committed = state;
      this.candidate = null;
      this.current = chooseMode(state, this.family);
      return {
        mode: this.current,
        state,
        duration: 1.2,
        onBeat: false,
        reason: 'cold',
      };
    }

    if (state === this.committed) {
      this.candidate = null;
      return null;
    }
    if (this.candidate !== state) {
      this.candidate = state;
      this.candidateSince = now;
      this.candidateRise = ENERGY_RANK[state] > ENERGY_RANK[this.committed];
      return null;
    }
    // A drop deserves a quick confirmation and a fast fade; receding sections
    // are given more time so a single quiet bar does not trigger a move.
    const confirm = this.candidateRise ? CONFIRM_RISE_SEC : CONFIRM_FALL_SEC;
    if (now - this.candidateSince < confirm) return null;
    if (this.switches >= this.maxSwitches(ctx.duration)) return null;
    const dwell = this.switches === 0 ? FIRST_DWELL_SEC : DWELL_SEC;
    if (now - this.lastSwitchAt < dwell) return null;

    const mode = chooseMode(state, this.family);
    this.committed = state;
    this.candidate = null;
    // A state change can map to the mode that is already on screen; keep the
    // section bookkeeping but don't spend a switch on an invisible change.
    if (mode === this.current) return null;
    this.current = mode;
    this.switches++;
    this.lastSwitchAt = now;
    return {
      mode: this.current,
      state,
      duration: this.candidateRise ? 0.9 : 2.0,
      onBeat: this.candidateRise,
      reason: 'section',
    };
  }

  private maxSwitches(duration: number | null): number {
    if (!duration) return 5;
    return Math.max(3, Math.min(8, Math.round(duration / 60) + 2));
  }
}
