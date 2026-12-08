/**
 * Guided pedal calibration: draws the Vidami Blue from above, lights up the
 * switch(es) to press for each step, and records every raw HID report the
 * pedal sends (presses, repeats and releases) so the chord map can be built
 * from what the hardware really does instead of from the manual.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { emitKeypressEvents } from 'node:readline';
import {
  ALT_OFF,
  ALT_ON,
  CURSOR_HIDE,
  CURSOR_SHOW,
  RESET,
  detectColorMode,
  stylePrefix,
  type ColorMode,
  type Style,
} from './tui/term.js';
import { THEME } from './tui/scene.js';
import type { PedalAction } from './hid.js';

export type SwitchId = 'speed' | 'loop' | 'back' | 'play' | 'forward';

export const SWITCH_LABEL: Record<SwitchId, string> = {
  speed: 'speed',
  loop: 'loop',
  back: 'back',
  play: 'play/pause',
  forward: 'forward',
};

export interface Step {
  id: string;
  /** Switches held down for the whole step. */
  hold: SwitchId[];
  /** Switch tapped (while `hold` is down, for combos). */
  tap?: SwitchId;
  kind: 'tap' | 'hold' | 'combo';
  title: string;
  /** What the manual says it does in Video Control mode. */
  manual: string;
  /** Action the chord should drive in `ytm listen`, if any. */
  action?: PedalAction;
}

export const HOLD_SECONDS = 3;

/** Video Control mode, every switch tapped and held, then the mode combos. */
export const STEPS: Step[] = [
  { id: 'speed.tap', hold: [], tap: 'speed', kind: 'tap', title: 'Tap SPEED', manual: 'slow down: 100 → 75 → 50 → 35 → 20%', action: 'speed_down' },
  { id: 'speed.hold', hold: ['speed'], kind: 'hold', title: 'Hold SPEED', manual: 'not documented', action: 'speed_reset' },
  { id: 'loop.tap', hold: [], tap: 'loop', kind: 'tap', title: 'Tap LOOP', manual: 'set loop start, then end, 3rd tap clears', action: 'repeat_one' },
  { id: 'loop.hold', hold: ['loop'], kind: 'hold', title: 'Hold LOOP', manual: 'not documented', action: 'repeat_off' },
  { id: 'back.tap', hold: [], tap: 'back', kind: 'tap', title: 'Tap BACK', manual: 'jump back 5 seconds', action: 'seek_back' },
  { id: 'back.hold', hold: ['back'], kind: 'hold', title: 'Hold BACK', manual: 'return to the start of the video or loop', action: 'restart' },
  { id: 'play.tap', hold: [], tap: 'play', kind: 'tap', title: 'Tap PLAY/PAUSE', manual: 'play or pause', action: 'toggle' },
  { id: 'play.hold', hold: ['play'], kind: 'hold', title: 'Hold PLAY/PAUSE', manual: 'clear speed and loop', action: 'play_normal' },
  { id: 'forward.tap', hold: [], tap: 'forward', kind: 'tap', title: 'Tap FORWARD', manual: 'jump forward 5 seconds', action: 'seek_forward' },
  { id: 'forward.hold', hold: ['forward'], kind: 'hold', title: 'Hold FORWARD', manual: 'scroll forward until Play/Pause is tapped', action: 'seek_forward_far' },
  { id: 'forward.exit', hold: [], tap: 'play', kind: 'tap', title: 'Tap PLAY/PAUSE to end the scroll', manual: 'ends the forward scroll' },
  { id: 'mode.check', hold: ['speed', 'forward'], tap: 'play', kind: 'combo', title: 'Hold SPEED + FORWARD, tap PLAY/PAUSE', manual: 'types the current mode name (blue LED blinks 3×)' },
  { id: 'mode.video', hold: ['speed', 'forward'], tap: 'back', kind: 'combo', title: 'Hold SPEED + FORWARD, tap BACK', manual: 'back to Video Control mode (blue LED blinks 3×)' },
];

// ---------------------------------------------------------------- drawing

export interface Cell {
  ch: string;
  style: Style | null;
}

export type SwitchState = 'idle' | 'tap' | 'hold' | 'active' | 'done';

/** Width/height of the drawn pedal, border included. */
export const PEDAL_W = 64;
export const PEDAL_H = 18;

/**
 * Switch centres inside the pedal, measured from Vidami's "Video Mode
 * Functions" diagram: Speed and Loop near the back edge, Back, Play/Pause and
 * Forward along the front edge where the foot rests.
 */
const SWITCH_POS: Record<SwitchId, { x: number; y: number }> = {
  speed: { x: 19, y: 4 },
  loop: { x: 44, y: 4 },
  back: { x: 7, y: 13 },
  play: { x: 32, y: 13 },
  forward: { x: 56, y: 13 },
};

const BODY: Style = { fg: '#7f9be0', bg: '#1f3a8a' };
const EDGE: Style = { fg: '#3d5cb8', bg: '#1f3a8a' };
const LOGO: Style = { fg: '#dbe5ff', bg: '#1f3a8a' };
const LABEL: Style = { fg: '#c4d2f5', bg: '#1f3a8a' };

function switchStyle(state: SwitchState, pulse: number): { ring: Style; cap: Style; label: Style } {
  const bg = '#1f3a8a';
  switch (state) {
    case 'tap':
      return {
        ring: { fg: pulse > 0.5 ? THEME.amberBright : THEME.amber, bg, bold: true },
        cap: { fg: THEME.amberBright, bg, bold: true },
        label: { fg: THEME.amberBright, bg, bold: true },
      };
    case 'hold':
      return {
        ring: { fg: pulse > 0.5 ? '#d9c8ff' : THEME.violet, bg, bold: true },
        cap: { fg: '#efe6ff', bg, bold: true },
        label: { fg: '#efe6ff', bg, bold: true },
      };
    case 'active':
      return {
        ring: { fg: THEME.ok, bg, bold: true },
        cap: { fg: '#ffffff', bg: '#3f7d34', bold: true },
        label: { fg: THEME.ok, bg, bold: true },
      };
    case 'done':
      return { ring: { fg: '#6f86c4', bg }, cap: { fg: THEME.ok, bg }, label: LABEL };
    default:
      return { ring: { fg: '#8c9cc4', bg }, cap: { fg: '#d3d8e2', bg }, label: LABEL };
  }
}

function put(grid: Cell[][], x: number, y: number, text: string, style: Style | null) {
  if (y < 0 || y >= grid.length) return;
  [...text].forEach((ch, i) => {
    const cx = x + i;
    if (cx >= 0 && cx < grid[y].length) grid[y][cx] = { ch, style };
  });
}

/**
 * The pedal seen from above (back edge at the top, your foot at the bottom),
 * with each switch drawn in its state. `tags` adds a word under a switch label
 * such as TAP or HOLD.
 */
export function drawPedal(
  states: Partial<Record<SwitchId, SwitchState>>,
  opts: { pulse?: number; tags?: Partial<Record<SwitchId, string>> } = {},
): Cell[][] {
  const pulse = opts.pulse ?? 0;
  const W = PEDAL_W;
  const H = PEDAL_H;
  // One row above the body for the power switch nub on the back edge.
  const grid: Cell[][] = Array.from({ length: H + 1 }, () =>
    Array.from({ length: W }, () => ({ ch: ' ', style: null as Style | null })),
  );
  const top = 1;
  for (let y = top; y < top + H; y += 1) {
    for (let x = 0; x < W; x += 1) grid[y][x] = { ch: ' ', style: BODY };
  }
  put(grid, 0, top, '▛' + '▀'.repeat(W - 2) + '▜', EDGE);
  put(grid, 0, top + H - 1, '▙' + '▄'.repeat(W - 2) + '▟', EDGE);
  for (let y = top + 1; y < top + H - 1; y += 1) {
    put(grid, 0, y, '▌', EDGE);
    put(grid, W - 1, y, '▐', EDGE);
  }
  // On/off switch sticks out of the back edge, a little right of centre.
  put(grid, 40, 0, '▄', { fg: '#3a3f4b' });

  // Logo: three partial rings and "vidami blue".
  const lx = 24;
  const ly = top + 9;
  put(grid, lx, ly, '((( vidami', LOGO);
  put(grid, lx + 8, ly + 1, 'blue', { ...LOGO, fg: '#a9bff5' });

  for (const id of Object.keys(SWITCH_POS) as SwitchId[]) {
    const { x, y } = SWITCH_POS[id];
    const s = switchStyle(states[id] ?? 'idle', pulse);
    const state = states[id] ?? 'idle';
    const cap = state === 'active' ? '███' : state === 'done' ? ' ✓ ' : ' ● ';
    put(grid, x - 3, top + y - 1, '╭───╮', s.ring);
    put(grid, x - 3, top + y, '│', s.ring);
    put(grid, x - 2, top + y, cap, s.cap);
    put(grid, x + 1, top + y, '│', s.ring);
    put(grid, x - 3, top + y + 1, '╰───╯', s.ring);
    const label = SWITCH_LABEL[id];
    put(grid, x - 1 - Math.floor(label.length / 2), top + y + 2, label, s.label);
    const tag = opts.tags?.[id];
    if (tag) put(grid, x - 1 - Math.floor(tag.length / 2), top + y + 3, tag, { ...s.label, inverse: true });
  }
  return grid;
}

export function gridLines(grid: Cell[][], mode: ColorMode): string[] {
  return grid.map((row) => {
    let out = '';
    let last = '';
    for (const cell of row) {
      const prefix = cell.style ? stylePrefix(cell.style, mode) : '';
      const key = prefix || 'none';
      if (key !== last) {
        out += RESET + prefix;
        last = key;
      }
      out += cell.ch;
    }
    return out + RESET;
  });
}

// ---------------------------------------------------------------- capture

export interface RawReport {
  /** ms since the step started */
  t: number;
  id: number;
  bytes: number[];
  mods?: number;
  keys?: number[];
  chord?: string;
}

export interface StepResult {
  step: string;
  title: string;
  skipped: boolean;
  reports: RawReport[];
}

export interface StepSummary {
  step: string;
  /** Distinct chords in the order they first appeared. */
  chords: string[];
  /** Reports with keys down. */
  presses: number;
  /** Longest time keys stayed down, in ms. */
  downMs: number;
  /** Key-down reports that repeated the previous chord (auto-repeat while held). */
  repeats: number;
}

export function summarise(result: StepResult): StepSummary {
  const chords: string[] = [];
  let presses = 0;
  let repeats = 0;
  let downAt: number | null = null;
  let downMs = 0;
  let previous = '';
  for (const r of result.reports) {
    const chord = r.chord ?? '';
    const down = (r.keys?.length ?? 0) > 0;
    if (down) {
      presses += 1;
      if (chord === previous) repeats += 1;
      if (!chords.includes(chord)) chords.push(chord);
      if (downAt == null) downAt = r.t;
    } else if (downAt != null) {
      downMs = Math.max(downMs, r.t - downAt);
      downAt = null;
    }
    previous = down ? chord : '';
  }
  return { step: result.step, chords, presses, downMs, repeats };
}

/** chord=action pairs for `ytm listen --map`, from the first chord of each step. */
export function suggestedMap(results: StepResult[]): string {
  const pairs: string[] = [];
  const seen = new Set<string>();
  for (const result of results) {
    const step = STEPS.find((s) => s.id === result.step);
    const chord = summarise(result).chords[0];
    if (!step?.action || !chord || seen.has(chord)) continue;
    seen.add(chord);
    pairs.push(`${chord}=${step.action}`);
  }
  return pairs.join(',');
}

export function calibrationPath() {
  return join(homedir(), 'Library', 'Application Support', 'ytm', 'pedal-calibration.json');
}

// ---------------------------------------------------------------- the guide

/** Quiet time after the last report before a step counts as finished. */
const QUIET_MS: Record<Step['kind'], number> = { tap: 1500, hold: 2000, combo: 2500 };
/** Terminal keys this close to pedal activity were typed by the pedal. */
const PEDAL_ECHO_MS = 400;

export interface CalibrateOptions {
  helper: string;
  device: string;
}

export function runCalibration(opts: CalibrateOptions): Promise<StepResult[] | null> {
  const mode = detectColorMode();
  const out = process.stdout;
  const results: StepResult[] = [];
  let index = 0;
  let stepStart = Date.now();
  let reports: RawReport[] = [];
  let downSince: number | null = null;
  let lastReport = 0;
  let lastActivity = 0;
  let connected = false;
  let status = 'waiting for the pedal…';
  let finished = false;

  const child = spawn(opts.helper, ['--device', opts.device, '--raw'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve) => {
    const finish = (value: StepResult[] | null) => {
      if (finished) return;
      finished = true;
      clearInterval(timer);
      child.kill();
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.pause();
      out.write(RESET + CURSOR_SHOW + ALT_OFF);
      resolve(value);
    };

    const startStep = (i: number) => {
      index = i;
      stepStart = Date.now();
      reports = [];
      downSince = null;
      lastReport = 0;
      if (index >= STEPS.length) finish(results);
    };

    const commit = (skipped: boolean) => {
      const step = STEPS[index];
      results.push({ step: step.id, title: step.title, skipped, reports });
      startStep(index + 1);
    };

    createInterface({ input: child.stdout! }).on('line', (line) => {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const now = Date.now();
      if (event.event === 'connect') {
        connected = true;
        status = `connected: ${String(event.device)}`;
      } else if (event.event === 'disconnect') {
        connected = false;
        status = `disconnected: ${String(event.device)} — turn the pedal on`;
      } else if (event.event === 'report' && index < STEPS.length) {
        connected = true;
        const keys = (event.keys as number[] | undefined) ?? [];
        reports.push({
          t: now - stepStart,
          id: Number(event.id),
          bytes: (event.bytes as number[]) ?? [],
          mods: event.mods as number | undefined,
          keys,
          chord: event.chord as string | undefined,
        });
        lastReport = now;
        lastActivity = now;
        if (keys.length && downSince == null) downSince = now;
        if (!keys.length) downSince = null;
      }
    });
    createInterface({ input: child.stderr! }).on('line', (line) => {
      if (/cannot open/.test(line)) status = line.replace(/^hid-listen: /, '');
    });
    child.on('exit', (code) => {
      if (!finished && code) {
        status = `hid-listen exited (${code}); allow Input Monitoring for this terminal`;
      }
    });

    // Keys: s skip, r redo the previous step, q / Ctrl+C quit. The pedal is a
    // keyboard too, so anything typed right around a pedal report is ignored.
    emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', (_s: string, key: { name?: string; ctrl?: boolean }) => {
      const at = Date.now();
      setTimeout(() => {
        if (Math.abs(lastActivity - at) < PEDAL_ECHO_MS) return;
        if (key?.ctrl && key.name === 'c') return finish(results.length ? results : null);
        if (key?.name === 'q') return finish(results.length ? results : null);
        if (key?.name === 's') return commit(true);
        if (key?.name === 'r' && results.length) {
          results.pop();
          startStep(index - 1);
        }
      }, PEDAL_ECHO_MS / 2);
    });

    out.write(ALT_ON + CURSOR_HIDE);
    const timer = setInterval(() => {
      if (finished) return;
      const now = Date.now();
      const step = STEPS[index];
      // A step is done once something arrived and everything is released again.
      // Holds may send one chord when the hold registers and another on release,
      // so give them the full hold time plus the quiet gap before moving on.
      const minMs = step.kind === 'hold' ? (HOLD_SECONDS + 1) * 1000 : 0;
      if (
        reports.length &&
        downSince == null &&
        now - lastReport > QUIET_MS[step.kind] &&
        lastReport - (stepStart + reports[0].t) >= 0 &&
        now - (stepStart + reports[0].t) >= minMs + QUIET_MS[step.kind]
      ) {
        commit(false);
        if (finished) return;
      }
      render(now);
    }, 50);

    const render = (now: number) => {
      const step = STEPS[index];
      const pulse = (Math.sin(now / 160) + 1) / 2;
      const states: Partial<Record<SwitchId, SwitchState>> = {};
      const tags: Partial<Record<SwitchId, string>> = {};
      const active = downSince != null;
      for (const id of step.hold) {
        states[id] = active ? 'active' : 'hold';
        tags[id] = step.kind === 'combo' ? ' HOLD ' : ` HOLD ${HOLD_SECONDS}s `;
      }
      if (step.tap) {
        states[step.tap] = active && step.kind === 'tap' ? 'active' : 'tap';
        tags[step.tap] = step.kind === 'combo' ? ' then TAP ' : ' TAP ';
      }
      const grid = drawPedal(states, { pulse, tags });
      const lines: string[] = [];
      const head = (s: string, style: Style) => stylePrefix(style, mode) + s + RESET;
      lines.push('');
      lines.push(
        '  ' +
          head(`Vidami Blue calibration`, { fg: THEME.text, bold: true }) +
          head(`   step ${index + 1} of ${STEPS.length}`, { fg: THEME.muted }),
      );
      lines.push('  ' + head('↑ back edge: power switch, LEDs, USB', { fg: THEME.faint }));
      for (const l of gridLines(grid, mode)) lines.push('  ' + l);
      lines.push('  ' + head('↓ front edge: your foot', { fg: THEME.faint }));
      lines.push('');
      const color = step.kind === 'tap' ? THEME.amberBright : '#d9c8ff';
      lines.push('  ' + head(step.title, { fg: color, bold: true }));
      lines.push('  ' + head(`manual: ${step.manual}`, { fg: THEME.muted }));
      lines.push('  ' + progressLine(step, now));
      lines.push('');
      const seen = summarise({ step: step.id, title: step.title, skipped: false, reports });
      lines.push(
        '  ' +
          head('received: ', { fg: THEME.muted }) +
          head(seen.chords.length ? seen.chords.join('  ') : '—', { fg: THEME.text }) +
          (seen.repeats ? head(`   (${seen.repeats} repeats)`, { fg: THEME.muted }) : ''),
      );
      lines.push(
        '  ' +
          head(connected ? '● ' : '○ ', { fg: connected ? THEME.ok : THEME.alert }) +
          head(status, { fg: THEME.muted }),
      );
      lines.push('');
      lines.push('  ' + head('s skip   r redo previous   q quit', { fg: THEME.faint }));
      out.write('\x1b[H' + lines.map((l) => l + '\x1b[K').join('\n') + '\x1b[J');
    };

    const progressLine = (step: Step, now: number) => {
      const style = (s: string, st: Style) => stylePrefix(st, mode) + s + RESET;
      if (step.kind === 'hold') {
        if (downSince == null && !reports.length) {
          return style(`press and keep holding for ${HOLD_SECONDS} seconds, then release`, { fg: THEME.text });
        }
        if (downSince == null) return style('released — recording…', { fg: THEME.ok });
        const held = (now - downSince) / 1000;
        const width = 24;
        const fill = Math.min(width, Math.round((held / HOLD_SECONDS) * width));
        const done = held >= HOLD_SECONDS;
        return (
          style('█'.repeat(fill), { fg: done ? THEME.ok : THEME.violet }) +
          style('░'.repeat(width - fill), { fg: THEME.faint }) +
          style(done ? '  release now' : `  ${held.toFixed(1)}s`, { fg: done ? THEME.ok : THEME.text })
        );
      }
      if (!reports.length) {
        return style(
          step.kind === 'combo'
            ? 'hold both, tap the third, then let go of everything'
            : 'one short tap',
          { fg: THEME.text },
        );
      }
      return style(downSince == null ? 'recording…' : 'got it — let go', { fg: THEME.ok });
    };
  });
}

/** Save the raw capture plus a per-step summary; returns the file path. */
export function saveCalibration(results: StepResult[], device: string): string {
  const path = calibrationPath();
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify(
      {
        device,
        recordedAt: new Date().toISOString(),
        summary: results.map(summarise),
        suggestedMap: suggestedMap(results),
        steps: results,
      },
      null,
      2,
    ),
  );
  return path;
}
