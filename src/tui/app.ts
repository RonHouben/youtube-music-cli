/** Full-screen player: header, visualizer, queue and key bindings. */
import { emitKeypressEvents, type Key } from 'node:readline';
import type { Client } from '../client.js';
import { Canvas } from './canvas.js';
import { THEME, Visualizer } from './scene.js';
import { installAudioTap, jumpToQueueItem, probePlayer, type PlayerProbe } from './probe.js';
import {
  ALT_OFF,
  ALT_ON,
  CLEAR,
  CURSOR_HIDE,
  CURSOR_SHOW,
  detectColorMode,
  lerpHex,
  truncate,
  type ColorMode,
  type Style,
} from './term.js';

export interface TuiOptions {
  fps?: number;
  showQueue?: boolean;
  color?: ColorMode;
}

interface QueueItem {
  index: number;
  title: string;
  byline: string;
  length: string | null;
  current: boolean;
}

type Tone = 'info' | 'ok' | 'alert';

const keys =
  'space play/pause  n/p track  <-> seek  m mute  l like  s shuffle  r repeat  j/k queue  enter play  q quit';
const keysMedium =
  'space play  n/p skip  <-> seek  s shuffle  r repeat  j/k queue  q quit';
const keysShort = 'space play  n/p skip  <-> seek  s shuf  r rep  j/k  q quit';

function clock(sec: number): string {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

const fg = (color: string, extra: Partial<Style> = {}): Style => ({ fg: color, ...extra });

export class Tui {
  private readonly canvas: Canvas;
  private readonly scene = new Visualizer();
  private readonly mode: ColorMode;
  private readonly frameMs: number;
  private readonly showQueue: boolean;

  private probe: PlayerProbe | null = null;
  private error: string | null = null;
  private items: QueueItem[] = [];
  private selected = 0;
  private follow = true;
  private busy = false;
  private running = false;

  private status = '';
  private tone: Tone = 'info';
  private statusUntil = 0;

  private prevLines: string[] | null = null;
  private w = 80;
  private h = 24;
  private timer: NodeJS.Timeout | null = null;
  private lastQueueAt = 0;
  private lastFrame = 0;
  private lastTapTry = 0;
  private baseT: number | null = null;
  private baseAt = 0;
  private lastBarT: number | null = null;
  private lastBarAt = 0;
  private tapOff = false;
  private entered = false;
  private lastTitle: string | null = null;

  private resolveStop: (() => void) | null = null;
  private readonly onResize = () => {
    this.measure();
    this.prevLines = null;
    process.stdout.write(CLEAR);
  };
  private readonly onKeypress = (str: string | undefined, key: Key | undefined) =>
    this.handleKey(str, key);
  private readonly onSignal = () => this.stop();

  constructor(
    private readonly client: Client,
    opts: TuiOptions = {},
  ) {
    this.mode = opts.color ?? detectColorMode();
    this.frameMs = 1000 / Math.max(1, Math.min(30, opts.fps ?? 12));
    this.canvas = new Canvas(80, 24);
    this.showQueue = opts.showQueue ?? true;
  }

  async run(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('the TUI needs an interactive terminal');
    }
    const done = new Promise<void>((resolve) => {
      this.resolveStop = resolve;
    });
    this.entered = true;
    process.stdout.write(ALT_ON + CLEAR + CURSOR_HIDE);
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', this.onKeypress);
    process.stdout.on('resize', this.onResize);
    process.on('SIGINT', this.onSignal);
    process.on('SIGTERM', this.onSignal);
    process.on('SIGHUP', this.onSignal);
    process.on('exit', this.restore);
    this.measure();
    this.running = true;
    this.loop();
    try {
      await done;
    } finally {
      this.stop();
    }
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    process.stdin.off('keypress', this.onKeypress);
    process.stdout.off('resize', this.onResize);
    process.off('SIGINT', this.onSignal);
    process.off('SIGTERM', this.onSignal);
    process.off('SIGHUP', this.onSignal);
    process.off('exit', this.restore);
    try {
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    } catch {
      /* already gone */
    }
    process.stdin.pause();
    this.restore();
    this.resolveStop?.();
  }

  private readonly restore = () => {
    if (!this.entered) return;
    this.entered = false;
    process.stdout.write(`${CURSOR_SHOW}${ALT_OFF}`);
  };

  private measure() {
    this.w = Math.max(1, process.stdout.columns ?? 80);
    this.h = Math.max(1, process.stdout.rows ?? 24);
  }

  private loop() {
    if (!this.running) return;
    const started = Date.now();
    this.tick()
      .catch((e) => {
        this.error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        if (!this.running) return;
        const spent = Date.now() - started;
        this.timer = setTimeout(() => this.loop(), Math.max(0, this.frameMs - spent));
      });
  }

  private async tick() {
    this.measure();
    const now = Date.now();
    const dt = this.lastFrame ? (now - this.lastFrame) / 1000 : 1 / 12;
    this.lastFrame = now;
    if (!this.busy) await this.poll();
    this.scene.update(dt, this.probe?.freq ?? null, Boolean(this.probe?.playing));
    this.draw();
  }

  private async poll() {
    const now = Date.now();
    try {
      const p = await probePlayer(this.client.tab);
      this.error = null;
      if (p.barT !== null && p.barT !== this.lastBarT) {
        this.lastBarT = p.barT;
        this.lastBarAt = now;
      }
      if (p.barT !== null && p.barT !== this.baseT) {
        this.baseT = p.barT;
        this.baseAt = now;
      }
      this.probe = p;
      if (p.title && p.title !== this.lastTitle) {
        if (this.lastTitle !== null) this.scene.reset();
        this.lastTitle = p.title;
      }
      if (p.hasVideo && p.aligned && !p.freq && now - this.lastTapTry > 3000) {
        this.lastTapTry = now;
        const tap = await installAudioTap(this.client.tab);
        this.tapOff = !tap.ok;
      } else if (p.freq) {
        this.tapOff = false;
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.tapOff = true;
    }

    if (!this.error && now - this.lastQueueAt > 1500) {
      this.lastQueueAt = now;
      try {
        const items = (await this.client.queueItems()) as QueueItem[];
        this.items = items;
        if (this.follow) {
          const at = items.findIndex((i) => i.current);
          if (at >= 0) this.selected = at;
        } else {
          this.selected = Math.max(0, Math.min(this.selected, items.length - 1));
        }
      } catch {
        /* leave the last queue on screen */
      }
    }
  }

  private get stalled(): boolean {
    const p = this.probe;
    if (!p) return false;
    if (p.state === 3) return true;
    if (!p.playing || p.barT === null) return false;
    return Date.now() - this.lastBarAt > 2500;
  }

  /** Progress clock: the player bar's value, interpolated between updates. */
  private get elapsed(): number {
    const p = this.probe;
    if (!p) return 0;
    const base = this.baseT ?? p.barT ?? p.t ?? 0;
    if (!p.playing || p.state === 3) return base;
    return Math.min(p.barD ?? Number.MAX_SAFE_INTEGER, base + (Date.now() - this.baseAt) / 1000);
  }

  private get duration(): number | null {
    const p = this.probe;
    if (!p) return null;
    return p.barD ?? p.d ?? null;
  }

  private setStatus(text: string, tone: Tone = 'info') {
    this.status = text;
    this.tone = tone;
    this.statusUntil = Date.now() + 3000;
  }

  private async action(label: string, fn: () => Promise<unknown>) {
    if (this.busy) return;
    this.busy = true;
    try {
      await fn();
      this.setStatus(label, 'ok');
      this.probe = await probePlayer(this.client.tab).catch(() => this.probe);
      this.lastQueueAt = 0;
    } catch (e) {
      this.setStatus(e instanceof Error ? e.message : String(e), 'alert');
    } finally {
      this.busy = false;
    }
  }

  private handleKey(str: string | undefined, key: Key | undefined) {
    if (!key) return;
    if (key.ctrl && key.name === 'c') {
      this.stop();
      return;
    }
    const name = key.name ?? str ?? '';
    if (name === 'q') {
      this.stop();
      return;
    }
    if (this.busy) return;
    const p = this.probe;

    switch (name) {
      case 'space':
        void this.action(p?.playing ? 'paused' : 'playing', () => this.client.toggle());
        break;
      case 'n':
        void this.action('next track', () => this.client.next());
        break;
      case 'p':
        void this.action('previous track', () => this.client.previous());
        break;
      case 'left':
        void this.seekBy(-5);
        break;
      case 'right':
        void this.seekBy(5);
        break;
      case 'm':
        void this.action(p?.muted ? 'unmuted' : 'muted', () => this.client.mute(!p?.muted));
        break;
      case 'l':
        void this.action(p?.liked ? 'unliked' : 'liked', () => this.client.like(!p?.liked));
        break;
      case 's': {
        const on = Boolean(p?.shuffle && !/off/i.test(p.shuffle) && p.shuffle !== 'Shuffle');
        void this.action(`shuffle ${on ? 'off' : 'on'}`, () => this.client.shuffle(!on));
        break;
      }
      case 'r': {
        const cur = (p?.repeat ?? '').toLowerCase();
        const next = cur.includes('off') ? 'all' : cur.includes('all') ? 'one' : 'off';
        void this.action(`repeat ${next}`, () => this.client.repeat(next as 'off' | 'all' | 'one'));
        break;
      }
      case 'j':
      case 'down':
        this.move(1);
        break;
      case 'k':
      case 'up':
        this.move(-1);
        break;
      case 'return': {
        const item = this.items[this.selected];
        if (!item) break;
        void this.action(`playing ${item.title}`, async () => {
          await jumpToQueueItem(this.client.tab, item.index);
          this.follow = true;
        });
        break;
      }
      default:
        break;
    }
  }

  private seekBy(delta: number) {
    if (this.duration == null) return;
    const target = Math.max(0, Math.min(this.duration, this.elapsed + delta));
    void this.action(`seek ${delta > 0 ? '+' : ''}${delta}s`, () => this.client.seek(target));
  }

  private move(delta: number) {
    if (!this.items.length) return;
    this.follow = false;
    this.selected = Math.max(0, Math.min(this.items.length - 1, this.selected + delta));
  }

  // ------------------------------------------------------------ drawing

  private draw() {
    const w = this.w;
    const h = this.h;
    if (this.canvas.w !== w || this.canvas.h !== h) {
      this.canvas.resize(w, h);
      this.prevLines = null;
      process.stdout.write(CLEAR);
    }
    this.canvas.clear();

    if (w < 44 || h < 11) {
      this.canvas.text(1, Math.floor(h / 2), truncate('terminal too small — need 44x11', w - 2), fg(THEME.alert));
      this.flush();
      return;
    }

    this.drawHeader();
    this.drawBody();
    this.drawFooter();
    this.flush();
  }

  private flush() {
    const { data, lines } = this.canvas.render(this.prevLines, this.mode);
    this.prevLines = lines;
    if (data) process.stdout.write(data);
  }

  private drawHeader() {
    const w = this.w;
    const p = this.probe;
    const title = p?.title ?? (this.error ? 'Player unavailable' : 'Connecting…');
    const icon = p?.playing ? '▶' : '‖';

    const total = this.duration;
    const dur = total ? `${clock(this.elapsed)} / ${clock(total)}` : p?.time ?? '';
    const right = `${icon} ${dur}`.trim();
    const titleMax = Math.max(8, w - right.length - 5);

    this.canvas.text(0, 0, ' ♪ ', fg(THEME.violet, { bold: true }));
    this.canvas.text(3, 0, truncate(title, titleMax), fg(THEME.amberBright, { bold: true }));
    this.canvas.text(w - right.length - 1, 0, right, fg(THEME.muted));

    const parts = (p?.byline ?? '').split(' • ');
    const meta = [parts[0], parts[1]].filter(Boolean).join(' · ');
    const badges: string[] = [];
    if (p?.shuffle && !/off/i.test(p.shuffle) && p.shuffle !== 'Shuffle') badges.push('SHUF');
    if (p?.repeat && /all|one/i.test(p.repeat)) badges.push(p.repeat.includes('one') ? 'REP1' : 'REP ALL');
    if (p?.muted) badges.push('MUTED');
    if (p && this.tapOff && p.hasVideo && p.playing) badges.push('NO AUDIO TAP');
    const badgeText = badges.join('  ');
    this.canvas.text(3, 1, truncate(meta, Math.max(8, w - badgeText.length - 8)), fg(THEME.muted));
    if (badgeText) this.canvas.text(w - badgeText.length - 1, 1, badgeText, fg(THEME.amberDim));

    this.drawProgress(2);
    this.drawBanner(3);
  }

  private drawProgress(row: number) {
    const w = this.w;
    const total = this.duration;
    const ratio = total ? Math.max(0, Math.min(1, this.elapsed / total)) : 0;
    if (!total) {
      this.canvas.hline(0, row, w, '─', fg(THEME.faint, { dim: true }));
      return;
    }
    const at = Math.min(w - 1, Math.max(0, Math.round(ratio * (w - 1))));
    for (let x = 0; x < w; x++) {
      if (x < at) {
        this.canvas.set(x, row, '━', fg(lerpHex(THEME.ember, THEME.amber, x / Math.max(1, w))));
      } else if (x > at) {
        this.canvas.set(x, row, '─', fg(THEME.faint, { dim: true }));
      }
    }
    this.canvas.set(at, row, '◆', fg(THEME.amberBright, { bold: true }));
  }

  private drawBanner(row: number) {
    let msg: string | null = null;
    let color: string = THEME.alert;
    if (this.error) {
      msg = `! ${this.error}`;
    } else if (this.stalled) {
      msg = '◌ buffering — connection looks slow';
      color = THEME.muted;
    }
    if (!msg) return;
    this.canvas.text(2, row, truncate(msg, this.w - 4), fg(color, { dim: !this.error }));
  }

  private drawBody() {
    const top = 4;
    const bh = this.h - 5;
    const w = this.w;
    if (bh <= 2) return;

    const wantQueue = this.showQueue && this.items.length > 0 && w >= 72;
    const qw = wantQueue ? Math.max(26, Math.min(38, Math.round(w * 0.32))) : 0;
    const vizW = wantQueue ? w - qw - 1 : w;

    this.scene.draw(this.canvas, 0, top, vizW, bh);

    if (!wantQueue) return;
    const sepX = w - qw - 1;
    this.canvas.vline(sepX, top, bh, '│', fg(THEME.faint, { dim: true }));
    this.drawQueue(sepX + 1, top, qw, bh);
  }

  private drawQueue(x: number, y: number, w: number, h: number) {
    const items = this.items;
    this.canvas.text(x + 1, y, 'QUEUE', fg(THEME.amberDim, { bold: true }));
    const count = `${items.length}`;
    this.canvas.text(x + w - count.length - 1, y, count, fg(THEME.faint));

    const rows = h - 1;
    if (rows < 1) return;
    const half = Math.floor(rows / 2);
    const maxTop = Math.max(0, items.length - rows);
    const anchor = this.follow ? items.findIndex((i) => i.current) : this.selected;
    const top = Math.max(0, Math.min(maxTop, (anchor < 0 ? 0 : anchor) - half));

    for (let r = 0; r < rows; r++) {
      const i = top + r;
      const item = items[i];
      if (!item) break;
      const rowY = y + 1 + r;
      const isSel = i === this.selected;
      const isCur = item.current;
      const base = isCur ? fg(THEME.amber, { bold: true }) : fg(THEME.muted);
      const style: Style = isSel ? { ...base, bg: '#33281c' } : base;

      const marker = isCur ? '▶' : ' ';
      const num = String(item.index + 1).padStart(2);
      const len = item.length ?? '';
      const titleW = w - 6 - (len ? len.length + 1 : 0);
      const title = truncate(item.title, Math.max(4, titleW));
      this.canvas.fill(x, rowY, w, ' ', isSel ? { bg: '#33281c' } : null);
      this.canvas.text(x, rowY, `${marker}${num} `, style);
      this.canvas.text(x + 4, rowY, title, style);
      if (len) this.canvas.text(x + w - len.length - 1, rowY, len, isSel ? style : fg(THEME.faint));
    }
  }

  private drawFooter() {
    const y = this.h - 1;
    const w = this.w;
    let left = w >= 110 ? keys : w >= 90 ? keysMedium : keysShort;
    let right = '';

    if (Date.now() < this.statusUntil && this.status) {
      right = this.status;
      const room = Math.max(0, w - right.length - 4);
      left = truncate(left, room);
    } else if (this.busy) {
      right = 'working…';
    }

    this.canvas.text(1, y, left, fg(THEME.faint, { dim: true }));
    if (right) {
      const color = this.tone === 'alert' ? THEME.alert : this.tone === 'ok' ? THEME.ok : THEME.muted;
      this.canvas.text(w - right.length - 1, y, right, fg(color));
    }
  }
}

export async function runTui(client: Client, opts: TuiOptions = {}): Promise<void> {
  const tui = new Tui(client, opts);
  await tui.run();
}
