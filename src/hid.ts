import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

/** One line from the `hid-listen` helper. */
export type HidEvent =
  | { event: 'connect'; device: string }
  | { event: 'disconnect'; device: string }
  | { event: 'device'; product: string }
  | { event: 'press'; chord: string; usage: number; mods: number };

/** Actions a pedal press can trigger. */
export const ACTIONS = [
  'toggle',
  'play',
  'pause',
  'next',
  'prev',
  'like',
  'unlike',
  'mute',
  'unmute',
  'seek_back',
  'seek_forward',
  'seek_back_far',
  'seek_forward_far',
  'restart',
  'speed_down',
  'speed_up',
  'speed_reset',
  'play_normal',
  'repeat_one',
  'repeat_off',
] as const;

export type PedalAction = (typeof ACTIONS)[number];

/**
 * Vidami Blue in Video Control mode (its default). The five switches — Speed,
 * Loop, Back, Play/Pause, Forward — each send one chord on tap and a different
 * one on hold, and all of them arrive as Ctrl chords rather than media keys.
 * The actions follow what the switches do on a lesson video: scrub 5 seconds,
 * restart, and change playback speed.
 * https://vidami.com/pages/vidami-blue-user-manual
 */
export const DEFAULT_MAP: Record<string, PedalAction> = {
  // Speed: cycle 100/75/50/35/20 %; hold to return to normal speed.
  'ctrl+`': 'speed_down',
  'ctrl+.': 'speed_reset',
  // Loop: YouTube Music has no section loop, so the closest is repeat.
  'ctrl+;': 'repeat_one',
  'ctrl+/': 'repeat_off',
  // Back: 5 seconds back; hold to go to the start.
  'ctrl+[': 'seek_back',
  'ctrl+p': 'restart',
  // Play/Pause; hold also clears speed, as the pedal does.
  'ctrl+k': 'toggle',
  'ctrl+\\': 'play_normal',
  // Forward: 5 seconds on; hold to jump further.
  'ctrl+]': 'seek_forward',
  'ctrl+,': 'seek_forward_far',
};

/** Video Control mode as seen in some firmware: taps use Shift instead of Ctrl. */
export const DEFAULT_MAP_SHIFT: Record<string, PedalAction> = {
  'shift+`': 'speed_down',
  'shift+.': 'speed_reset',
  'shift+;': 'repeat_one',
  'shift+/': 'repeat_off',
  'shift+[': 'seek_back',
  'shift+p': 'restart',
  'shift+k': 'toggle',
  'shift+\\': 'play_normal',
  'shift+]': 'seek_forward',
  'shift+,': 'seek_forward_far',
};

/** Parse `ctrl+[=prev,ctrl+k=toggle` into a chord → action map. */
export function parseMap(spec: string, base: Record<string, PedalAction> = {}) {
  const map: Record<string, PedalAction> = { ...base };
  for (const raw of spec.split(',')) {
    const pair = raw.trim();
    if (!pair) continue;
    // Split on the last '=' so the '=' key itself can be a chord.
    const at = pair.lastIndexOf('=');
    if (at <= 0) throw new Error(`Invalid mapping "${pair}": expected chord=action`);
    // "ctrl+=like" is ambiguous: the empty token means a missing action.
    const rawChord = pair.slice(0, at).trim();
    const chord = normaliseChord(rawChord);
    if (!chord || rawChord.endsWith('+')) {
      throw new Error(
        `Invalid mapping "${pair}": expected chord=action (write "ctrl+==like" for the = key)`,
      );
    }
    const action = pair.slice(at + 1).trim().toLowerCase();
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`Unknown action "${action}" (use ${ACTIONS.join(', ')})`);
    }
    map[chord] = action as PedalAction;
  }
  return map;
}

/** Lower-case modifiers, drop spaces, keep key tokens as-is. */
export function normaliseChord(chord: string) {
  return chord
    .split('+')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .join('+');
}

/** Locations to look for the compiled helper, most specific first. */export function helperCandidates(): string[] {
  const here = process.argv[1] ? dirname(process.argv[1]) : process.cwd();
  return [
    process.env.YTM_HID_HELPER,
    join(here, 'hid-listen'),
    join(here, '..', 'native', 'hid-listen'),
    join(here, '..', '..', 'native', 'hid-listen'),
    join(process.cwd(), 'native', 'hid-listen'),
  ].filter((p): p is string => Boolean(p));
}

export function findHelper(): string | null {
  return helperCandidates().find((p) => existsSync(p)) ?? null;
}

export interface PedalOptions {
  /** Product-name substring to match, e.g. "Vidami". */
  device?: string;
  onEvent: (event: HidEvent) => void;
  onError?: (message: string) => void;
  onExit?: (code: number | null) => void;
}

/** Spawn the helper and stream its events. */
export function watchPedal(opts: PedalOptions): ChildProcess {
  const helper = findHelper();
  if (!helper) {
    throw new Error(
      'hid-listen helper is not built; run "npm run build:native" (needs the Xcode command line tools)',
    );
  }
  const child = spawn(helper, ['--device', opts.device ?? 'Vidami'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  createInterface({ input: child.stdout! }).on('line', (line) => {
    const text = line.trim();
    if (!text.startsWith('{')) {
      if (text) opts.onError?.(text);
      return;
    }
    try {
      opts.onEvent(JSON.parse(text) as HidEvent);
    } catch {
      opts.onError?.(`unreadable event: ${text}`);
    }
  });
  createInterface({ input: child.stderr! }).on('line', (line) => {
    if (line.trim()) opts.onError?.(line.trim());
  });
  child.on('exit', (code) => opts.onExit?.(code));
  return child;
}

/** Ask the helper which matching devices it can see right now. */
export function listPedals(device = 'Vidami', timeoutMs = 4000): Promise<string[]> {
  const helper = findHelper();
  if (!helper) return Promise.resolve([]);
  return new Promise((resolve) => {
    const found: string[] = [];
    const child = spawn(helper, ['--device', device, '--list'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    createInterface({ input: child.stdout! }).on('line', (line) => {
      try {
        const event = JSON.parse(line) as HidEvent;
        if (event.event === 'device') found.push(event.product);
      } catch {
        /* ignore */
      }
    });
    child.on('exit', () => {
      clearTimeout(timer);
      resolve(found);
    });
  });
}

// ---------------------------------------------------------------- remapping
//
// The pedal sends plain key chords, so whatever app is in front also sees them
// (Ctrl+K opens Chrome's address bar, Ctrl+P the print dialog). `hidutil` can
// rewrite the usages per device: the system then delivers harmless F13-F19
// while the raw HID reports - what hid-listen reads - keep the original chord.

const KEY_USAGE: Record<string, number> = (() => {
  const table: Record<string, number> = {};
  for (let i = 0; i < 26; i += 1) table[String.fromCharCode(97 + i)] = 0x04 + i;
  for (let i = 1; i <= 9; i += 1) table[String(i)] = 0x1d + i;
  table['0'] = 0x27;
  for (let i = 1; i <= 24; i += 1) table[`f${i}`] = i <= 12 ? 0x39 + i : 0x67 + (i - 12);
  return Object.assign(table, {
    return: 0x28,
    esc: 0x29,
    backspace: 0x2a,
    tab: 0x2b,
    space: 0x2c,
    '-': 0x2d,
    '=': 0x2e,
    '[': 0x2f,
    ']': 0x30,
    '\\': 0x31,
    ';': 0x33,
    "'": 0x34,
    '`': 0x35,
    ',': 0x36,
    '.': 0x37,
    '/': 0x38,
    left: 0x50,
    right: 0x4f,
    up: 0x52,
    down: 0x51,
  });
})();

/** HID usage for the last token of a chord ("ctrl+[" → 0x2f). */
export function usageOf(chord: string): number | null {
  const parts = chord.split('+').filter(Boolean);
  const key = (parts[parts.length - 1] ?? '').toLowerCase();
  return KEY_USAGE[key] ?? null;
}

/** Unused function keys: macOS and most apps leave them alone. */
const SAFE_KEYS = [
  0x68, 0x69, 0x6a, 0x6b, 0x6c, 0x6d, 0x6e, 0x6f, 0x70, 0x71, 0x72, 0x73,
]; // F13-F24

const hidutil = (product: string, mappings: object[]) =>
  spawnSync(
    'hidutil',
    [
      'property',
      '--matching',
      JSON.stringify({ Product: product }),
      '--set',
      JSON.stringify({ UserKeyMapping: mappings }),
    ],
    { encoding: 'utf8' },
  );

export interface RemapResult {
  applied: number;
  skipped: string[];
}

/** Send this device's pedal chords to F13-F19 so other apps ignore them. */
export function applyRemap(product: string, chords: string[]): RemapResult {
  const mappings: object[] = [];
  const skipped: string[] = [];
  for (const chord of chords) {
    const usage = usageOf(chord);
    const dst = SAFE_KEYS[mappings.length];
    if (usage == null || dst == null) {
      skipped.push(chord);
      continue;
    }
    mappings.push({
      HIDKeyboardModifierMappingSrc: 0x700000000 + usage,
      HIDKeyboardModifierMappingDst: 0x700000000 + dst,
    });
  }
  const res = hidutil(product, mappings);
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(res.stderr.trim() || 'hidutil failed');
  return { applied: mappings.length, skipped };
}

/** Drop the remapping (the pedal speaks plain chords again). */
export function clearRemap(product: string) {
  const res = hidutil(product, []);
  if (res.error || res.status !== 0) {
    throw res.error ?? new Error(res.stderr?.trim() || 'hidutil failed');
  }
}
