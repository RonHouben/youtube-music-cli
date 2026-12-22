/** Full-screen player: header, visualizer, queue and key bindings. */
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { emitKeypressEvents, type Key } from 'node:readline';
import { PassThrough } from 'node:stream';
import { HEADLESS_PROFILE } from '../cdp.js';
import type { Client } from '../client.js';
import { formatDate, groupCredits, type SongInfo } from '../credits.js';
import { cachedSongIds, songInfo } from '../info.js';
import {
  albumPlaylistId,
  libraryAlbums,
  libraryPlaylists,
  searchAlbums,
  searchPlaylists,
  searchSongs,
  type AlbumRef,
  type PlaylistRef,
} from '../api.js';
import { Canvas, modalRect } from './canvas.js';
import { editInput, insertText, scrollStart, type EditKey, type LineInput } from './input.js';
import { loopBadge, timelineCells, timelinePosition } from './timeline.js';
import { THEME, Visualizer } from './scene.js';
import { artPrior, VisualDirector, type VisualizerChoice } from './mood.js';
import { fallbackArt, gridFromPixels, type ArtGrid } from './art.js';
import { createMouseFilter, MOUSE_OFF, MOUSE_ON, type MouseEvent } from './mouse.js';
import { Crossfader } from './crossfade.js';
import {
  fetchArtGrid,
  installAudioTap,
  jumpToQueueItem,
  probePlayer,
  type PlayerProbe,
} from './probe.js';
import { loadOfflineLibrary, type OfflineReport } from '../offline.js';
import {
  inventoryBannerText,
  priorInventoryWarning,
  type InventoryAssessment,
} from '../inventory.js';
import { chromeProfileInUse, readSyncLock, readSyncState } from '../sync.js';
import {
  describeTarget,
  downloadTarget,
  targetFromSearch,
  targetKey,
  type DownloadTarget,
} from '../download.js';
import {
  catalogQuery,
  catalogResults,
  filterLabel,
  hasTerms,
  localResults,
  MAX_RESULTS,
  mergeAndRank,
  parseQuery,
  primaryByline,
  type ResultKind,
  type SearchResult,
} from './search.js';
import { detailKey, loadSearchDetail, type DetailTrack, type SearchDetail } from './details.js';
import {
  ALT_OFF,
  ALT_ON,
  CLEAR,
  CURSOR_HIDE,
  CURSOR_SHOW,
  detectColorMode,
  lerpHex,
  textWidth,
  truncate,
  wrapText,
  type ColorMode,
  type Style,
} from './term.js';

export interface TuiOptions {
  fps?: number;
  showQueue?: boolean;
  color?: ColorMode;
  /** Start with offline mode on (the `o` key toggles it either way). */
  offline?: boolean;
  /** true forces a Chrome download sync, false disables it; default checks. */
  sync?: boolean;
  /** 'auto' follows the song's sections; a mode id keeps it fixed. */
  visualizer?: VisualizerChoice;
  /** Crossfade overlap in seconds; 0 disables it. Default 3 or YTM_CROSSFADE. */
  crossfade?: number;
}

function crossfadeSeconds(explicit?: number): number {
  if (explicit !== undefined) return Math.max(0, Math.min(12, explicit));
  const raw = process.env.YTM_CROSSFADE;
  if (raw == null || raw.trim() === '') return 3;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(12, parsed)) : 3;
}

interface QueueItem {
  index: number;
  title: string;
  byline: string;
  length: string | null;
  current: boolean;
  videoId: string | null;
  /** Shown immediately while the browser queue catches up. */
  pending?: boolean;
}

interface PendingQueueJob {
  id: number;
  rows: QueueItem[];
}

interface DetailView {
  key: string;
  status: 'loading' | 'ready' | 'error';
  data?: SearchDetail;
  error?: string;
}

interface DetailRow {
  text: string;
  duration?: string;
  tone: 'meta' | 'track' | 'note' | 'credit' | 'fact';
  /** Index into the detail's track list, set on selectable track rows. */
  trackIndex?: number;
}

interface SearchState {
  open: boolean;
  query: string;
  /** Text cursor inside the query, in code points. */
  cursor: number;
  results: SearchResult[];
  selected: number;
  /** Where keys go: the query input, or the highlighted result row. */
  focus: 'input' | 'results';
  /** Whether the selected row's detail panel is open. */
  expanded: boolean;
  /** Selected child track under an expanded album/playlist, or null for the row. */
  track: number | null;
  detail: DetailView | null;
  /** Bumped when the detail target changes so stale fetches are dropped. */
  detailSeq: number;
  loading: boolean;
  error: string | null;
  /** When the debounced search should run (epoch ms, 0 = idle). */
  due: number;
  /** Bumped on every edit so stale responses are dropped. */
  seq: number;
  ranQuery: string;
}

/** The `i` card: credits and facts for whatever the player is on. */
interface InfoView {
  status: 'closed' | 'loading' | 'ready' | 'error';
  /** Track the view belongs to, so a late answer for an earlier track is dropped. */
  key: string;
  /** True when the card follows the queue selection rather than the player. */
  queued?: boolean;
  data?: SongInfo;
  error?: string;
  scroll: number;
}

/** Which track `i` should describe: the selected queue row, else what plays. */
export interface InfoTarget {
  videoId?: string;
  title?: string;
  byline?: string;
  queued: boolean;
}

export function infoTarget(
  items: Array<{ videoId: string | null; title: string; byline: string; current: boolean }>,
  selected: number,
  playing: { videoId: string | null; title: string | null; byline: string | null } | null,
): InfoTarget | null {
  const row = items[selected];
  if (row && !row.current) {
    return {
      videoId: row.videoId ?? undefined,
      title: row.title,
      byline: row.byline,
      queued: true,
    };
  }
  if (playing?.title || playing?.videoId) {
    return {
      videoId: playing.videoId ?? undefined,
      title: playing.title ?? undefined,
      byline: playing.byline ?? undefined,
      queued: false,
    };
  }
  return null;
}

/** Tone of one line inside the `i` card. */
type InfoTone = 'title' | 'section' | 'meta' | 'credit' | 'fact' | 'note';

/** Text-field keys in the search box: arrows, Home/End and the usual Emacs/⌥ chords. */
function inputKey(name: string, key: Key): EditKey | null {
  // ⌥← / ⌥→ arrive as meta+arrow or as ESC b / ESC f.
  if (key.meta && (name === 'left' || name === 'b')) return 'wordLeft';
  if (key.meta && (name === 'right' || name === 'f')) return 'wordRight';
  if (key.meta && name === 'backspace') return 'deleteWord';
  if (key.ctrl && name === 'left') return 'wordLeft';
  if (key.ctrl && name === 'right') return 'wordRight';
  if (key.ctrl) {
    if (name === 'a') return 'home';
    if (name === 'e') return 'end';
    if (name === 'b') return 'left';
    if (name === 'f') return 'right';
    if (name === 'd') return 'delete';
    if (name === 'w') return 'deleteWord';
    if (name === 'u') return 'clear';
    return null;
  }
  if (key.meta) return null;
  switch (name) {
    case 'left':
    case 'right':
    case 'home':
    case 'end':
    case 'backspace':
    case 'delete':
      return name;
    default:
      return null;
  }
}

type Tone = 'info' | 'ok' | 'alert';

const keys =
  'space play/pause  n/p track  <-> seek  l like  s shuffle  r repeat  j/k queue  backspace remove  enter play  / search  i info  o online/offline  v vis  a auto  q quit';
const keysMedium =
  'space play  n/p skip  <-> seek  s shuf  r rep  j/k  backspace remove  / search  i info  o off/on  q quit';
const keysShort = 'space play  n/p skip  / find  backspace remove  o off/on  q quit';

/** First queue row worth showing: the current item, hiding already-played rows. */
export function queueStartIndex(items: Array<{ current: boolean }>): number {
  const at = items.findIndex((item) => item.current);
  return at < 0 ? 0 : at;
}

/** Keep a queue selection on the current or an upcoming row. */
export function clampQueueSelection(items: Array<{ current: boolean }>, selected: number): number {
  return Math.max(queueStartIndex(items), Math.min(selected, items.length - 1));
}

/** Move the queue selection by `delta`, never onto an already-played row. */
export function moveQueueSelection(
  items: Array<{ current: boolean }>,
  selected: number,
  delta: number,
): number {
  const start = queueStartIndex(items);
  return Math.max(start, Math.min(items.length - 1, selected + delta));
}

/** Clamp a relative seek to the track, leaving a little room at the end. */
export function seekPosition(elapsed: number, delta: number, duration: number | null): number {
  const target = Math.max(0, elapsed + delta);
  return duration === null ? target : Math.min(target, Math.max(0, duration - 0.25));
}

/** Position of the next row in `delta` direction whose track is stored offline. */
export function nextDownloaded(
  items: Array<{ videoId: string | null }>,
  from: number,
  delta: 1 | -1,
  has: (videoId: string | null) => boolean,
): number | null {
  for (let i = from + delta; i >= 0 && i < items.length; i += delta) {
    if (has(items[i].videoId)) return i;
  }
  return null;
}

export type InfoKeyAction = 'close' | 'up' | 'down' | 'top' | 'quit' | null;

/** What a key does while the song info card is open. Escape arrives as
 * `escape` from readline; both spellings are accepted so the card always
 * closes with `esc`.
 */
export function infoKeyAction(name: string): InfoKeyAction {
  switch (name) {
    case 'escape':
    case 'esc':
    case 'i':
    case 'return':
    case 'enter':
    case 'left':
      return 'close';
    case 'k':
    case 'up':
      return 'up';
    case 'j':
    case 'down':
      return 'down';
    case 'g':
      return 'top';
    case 'q':
      return 'quit';
    default:
      return null;
  }
}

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

/** Header rows: title, spacer, artist/meta, the progress bar and the banner. */
const HEADER_ROWS = 5;
const BODY_TOP = HEADER_ROWS;
const PROGRESS_ROW = 3;

export class Tui {
  private readonly canvas: Canvas;
  private readonly scene = new Visualizer();
  private readonly mode: ColorMode;
  private readonly frameMs: number;
  private readonly showQueue: boolean;
  private readonly crossfader: Crossfader;

  /** Key bytes after the SGR mouse reports have been removed. */
  private readonly input = new PassThrough();
  private readonly filterMouse = createMouseFilter((event) => this.onMouse(event));

  private artUrl: string | null = null;
  private artPending: string | null = null;
  private artSeq = 0;
  private artGrid: ArtGrid | null = null;
  private readonly artCache = new Map<string, ArtGrid>();
  private readonly artFailed = new Set<string>();

  private probe: PlayerProbe | null = null;
  private error: string | null = null;
  private items: QueueItem[] = [];
  private selected = 0;
  private follow = true;
  private busy = false;
  private running = false;
  private offline = false;
  private offlineTracks: Set<string> | null = null;
  private offlineAlbums: Set<string> | null = null;
  private offlineReport: OfflineReport | null = null;
  private offlinePromise: Promise<boolean> | null = null;
  private offlineError: string | null = null;

  private readonly visSetting: VisualizerChoice;
  private autoVis: boolean;
  private readonly director = new VisualDirector();
  private lastVisAt = 0;

  private libAlbums: AlbumRef[] | null = null;
  private libPlaylists: PlaylistRef[] | null = null;
  private libPromise: Promise<void> | null = null;
  private readonly detailCache = new Map<string, SearchDetail>();

  private info: InfoView = { status: 'closed', key: '', scroll: 0 };

  /** Queue ids waiting to be warmed, in the order they will play. */
  private prefetchOrder: string[] = [];
  private readonly prefetchQueued = new Set<string>();
  /** Ids answered this session: cached on disk, or fetched just now. */
  private readonly prefetchDone = new Set<string>();
  /** Ids that failed, and when to try them again. */
  private readonly prefetchRetry = new Map<string, number>();
  private prefetching = false;
  /** Queue shape the current plan was built from. */
  private prefetchSignature = '';

  private readonly search: SearchState = {
    open: false,
    query: '',
    cursor: 0,
    results: [],
    selected: 0,
    focus: 'input',
    expanded: false,
    track: null,
    detail: null,
    detailSeq: 0,
    loading: false,
    error: null,
    due: 0,
    seq: 0,
    ranQuery: '',
  };

  /** Target keys whose download is still in flight, for the search badge. */
  private readonly downloading = new Set<string>();

  private status = '';
  private tone: Tone = 'info';
  private statusUntil = 0;

  private syncing = false;
  private syncBlocking = false;
  private syncChild: ChildProcess | null = null;
  private lastLockAt = 0;
  private syncStartedAt = 0;
  /** Downloads that exist only in the player and are waiting for Chrome. */
  private toChromePending = 0;
  /** Persistent warning when a download inventory unexpectedly dropped or failed to read. */
  private inventoryWarning: string | null = null;
  private inventoryBanner: string | null = null;
  /** Status of the last inventory check, for the header badge. */
  private inventoryStatus: InventoryAssessment['status'] | null = null;
  /** Player profile path from the sync status, used to check the durable inventory. */
  private offlineProfile: string | null = null;
  private readonly syncOption: boolean | undefined;

  private prevLines: string[] | null = null;
  private w = 80;
  private h = 24;
  private timer: NodeJS.Timeout | null = null;
  private lastQueueAt = 0;
  /** Actions run one at a time instead of dropping presses while busy. */
  private actionChain: Promise<void> = Promise.resolve();
  private pendingQueue: PendingQueueJob[] = [];
  private pendingQueueSeq = 0;
  private lastWheelAt = 0;
  private seekQueue = 0;
  private seekRunning = false;
  private scrubbing = false;
  private scrubTarget: number | null = null;
  private scrubRunning = false;
  private lastScrubSeek = 0;
  /** Last requested position, kept until the player bar catches up. */
  private seekAnchor: number | null = null;
  private seekAnchorAt = 0;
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
  private readonly onInput = (chunk: Buffer) => {
    const keys = this.filterMouse(chunk);
    if (keys) this.input.write(keys);
  };
  private readonly onMouse = (event: MouseEvent) => {
    if (event.wheel) {
      this.onWheel(event);
      return;
    }
    if (this.search.open || this.info.status !== 'closed') {
      this.scrubbing = false;
      this.scene.clearPointer();
      return;
    }
    const onTimeline = event.y === PROGRESS_ROW && event.x >= 0 && event.x < this.w;
    if (!this.scrubbing) {
      if (
        !event.motion &&
        !event.release &&
        event.button === 0 &&
        onTimeline &&
        this.duration != null
      ) {
        this.scrubbing = true;
        this.scrubAt(event.x, false);
        this.scene.clearPointer();
        return;
      }
      if (!event.motion && !event.release && onTimeline) {
        this.scene.clearPointer();
        return;
      }
    } else {
      if (event.release) {
        this.scrubbing = false;
        this.scrubAt(event.x, true);
        return;
      }
      if (event.motion && event.button === 0) {
        this.scrubAt(event.x, false);
        return;
      }
    }
    if (event.release) {
      this.scene.clearPointer();
      return;
    }
    const top = BODY_TOP;
    const bh = this.h - BODY_TOP - 1;
    if (this.w < 44 || this.h < 11 || bh <= 2) {
      this.scene.clearPointer();
      return;
    }
    const q = this.queuePane();
    const vizW = q ? q.x - 1 : this.w;
    if (event.x < 0 || event.x >= vizW || event.y < top || event.y >= top + bh) {
      this.scene.clearPointer();
      return;
    }
    this.scene.setPointer(event.x, event.y - top, Date.now());
  };

  /** Wheel over the queue pane moves its selection, throttled for trackpads. */
  private onWheel(event: MouseEvent) {
    const q = this.queuePane();
    if (!q) return;
    if (event.x < q.x || event.x >= q.x + q.w) return;
    if (event.y < q.top || event.y >= q.top + q.h) return;
    const now = Date.now();
    if (now - this.lastWheelAt < 50) return;
    this.lastWheelAt = now;
    this.move(event.wheel === 'down' ? 1 : -1);
  }

  /** Queue pane geometry, or null when the pane is hidden. */
  private queuePane(): { x: number; w: number; top: number; h: number } | null {
    const top = BODY_TOP;
    const h = this.h - BODY_TOP - 1;
    if (
      !this.showQueue ||
      (!this.items.length && !this.pendingQueue.length) ||
      this.w < 72 ||
      h <= 2
    ) {
      return null;
    }
    const w = Math.max(26, Math.min(38, Math.round(this.w * 0.32)));
    return { x: this.w - w, w, top, h };
  }
  private readonly onSignal = () => this.stop();

  constructor(
    private readonly client: Client,
    opts: TuiOptions = {},
  ) {
    this.mode = opts.color ?? detectColorMode();
    this.frameMs = 1000 / Math.max(1, Math.min(30, opts.fps ?? 30));
    this.canvas = new Canvas(80, 24);
    this.showQueue = opts.showQueue ?? true;
    this.offline = Boolean(opts.offline);
    this.syncOption = opts.sync;
    this.crossfader = new Crossfader(client, crossfadeSeconds(opts.crossfade));
    this.visSetting = opts.visualizer ?? 'auto';
    this.autoVis = this.visSetting === 'auto';
    if (this.visSetting !== 'auto') {
      this.scene.setMode(this.visSetting, { morph: false });
    }
    this.director.reset(artPrior(null), Date.now() / 1000);
  }

  async run(): Promise<void> {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error('the TUI needs an interactive terminal');
    }
    const done = new Promise<void>((resolve) => {
      this.resolveStop = resolve;
    });
    this.entered = true;
    process.stdout.write(ALT_ON + CLEAR + CURSOR_HIDE + MOUSE_ON);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    emitKeypressEvents(this.input);
    this.input.on('keypress', this.onKeypress);
    process.stdin.on('data', this.onInput);
    process.stdout.on('resize', this.onResize);
    process.on('SIGINT', this.onSignal);
    process.on('SIGTERM', this.onSignal);
    process.on('SIGHUP', this.onSignal);
    process.on('exit', this.restore);
    this.measure();
    this.running = true;
    const startupState = readSyncState();
    this.toChromePending = startupState?.playerOnly ?? 0;
    if (startupState?.inventory && startupState.inventory.status !== 'ok') {
      this.inventoryStatus = startupState.inventory.status;
      this.inventoryWarning = startupState.inventory.summary ?? startupState.inventory.status;
      this.inventoryBanner = inventoryBannerText(
        startupState.inventory as unknown as InventoryAssessment,
      );
    }
    this.offlineProfile = null;
    this.loop();
    const syncing = this.startSyncIfNeeded();
    if (this.offline && !syncing) this.loadOffline();
    try {
      await done;
    } finally {
      this.stop();
    }
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    void this.crossfader.dispose();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.input.off('keypress', this.onKeypress);
    process.stdin.off('data', this.onInput);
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
    process.stdout.write(`${MOUSE_OFF}${CURSOR_SHOW}${ALT_OFF}`);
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
    if (this.search.open && this.search.due && now >= this.search.due) {
      this.search.due = 0;
      void this.runSearch();
    }
    if (now - this.lastLockAt > 300) {
      this.lastLockAt = now;
      const lock = readSyncLock();
      if (lock) {
        // A sync started by us or by a manual `ytm sync`.
        this.syncing = true;
        this.syncBlocking = lock.phase === 'syncing';
      } else if (this.syncing && !this.syncChild) {
        this.finishSync(true);
      }
    }
    if (!this.busy && !(this.syncing && this.syncBlocking)) await this.poll();
    const probe = this.probe;
    if (!this.busy && !this.offline && !(this.syncing && this.syncBlocking) && probe) {
      const currentAt = this.items.findIndex((item) => item.current);
      const nextItem =
        currentAt >= 0 ? this.items.slice(currentAt + 1).find((item) => item.videoId) : null;
      const remaining =
        probe.playerT != null && probe.playerD != null
          ? probe.playerD - probe.playerT
          : probe.barT != null && probe.barD != null
            ? probe.barD - probe.barT
            : null;
      this.crossfader.nudge({
        videoId: probe.videoId,
        nextVideoId: nextItem?.videoId ?? null,
        remaining,
        playing: Boolean(probe.playing),
        muted: probe.muted,
      });
    }
    this.scene.update(
      dt,
      this.probe?.freq ?? null,
      Boolean(this.probe?.playing),
      this.probe?.wave ?? null,
      this.probe?.left ?? null,
      this.probe?.right ?? null,
    );
    this.feedVisualizer(dt, now);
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
      if (this.seekAnchor !== null && p.barT !== null) {
        // Drop the optimistic clock once the bar agrees or the seek went stale.
        if (Math.abs(p.barT - this.seekAnchor) <= 1.5 || now - this.seekAnchorAt > 1500) {
          this.seekAnchor = null;
        }
      }
      // While a seek settles the bar can still show the old position; keep the
      // optimistic clock we set on the key press until it catches up.
      if (p.barT !== null && p.barT !== this.baseT && this.seekAnchor === null) {
        this.baseT = p.barT;
        this.baseAt = now;
      }
      this.probe = p;
      this.syncArt(p.art);
      if (p.title && p.title !== this.lastTitle) {
        if (this.lastTitle !== null) this.scene.reset();
        this.lastTitle = p.title;
        this.seekAnchor = null;
        this.startVisTrack();
      }
      if (
        p.hasVideo &&
        p.playing &&
        (!p.freq || p.tapState !== 'running' || !p.tapReady) &&
        now - this.lastTapTry > 1000
      ) {
        this.lastTapTry = now;
        const tap = await installAudioTap(this.client.tab);
        this.tapOff = !tap.ok;
      } else if (p.freq && p.tapState === 'running') {
        this.tapOff = false;
      }
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
      this.tapOff = true;
    }

    if (!this.error && now - this.lastQueueAt > 1500) {
      this.lastQueueAt = now;
      try {
        this.applyQueueItems((await this.client.queueItems()) as QueueItem[]);
      } catch {
        /* leave the last queue on screen */
      }
    }
  }

  private applyQueueItems(items: QueueItem[]) {
    this.items = items;
    this.planPrefetch();
    if (this.follow) {
      const at = items.findIndex((i) => i.current);
      this.selected = at >= 0 ? at : clampQueueSelection(items, this.selected);
    } else {
      this.selected = clampQueueSelection(items, this.selected);
      // Playback reached the row we were browsing: follow it again.
      if (items[this.selected]?.current) this.follow = true;
    }
  }

  private syncArt(url: string | null) {
    if (url && url === this.artPending) return;
    if (url && url === this.artUrl) {
      if (this.artPending !== null) {
        this.artPending = null;
        this.artSeq++;
      }
      return;
    }

    const seq = ++this.artSeq;
    this.artPending = url;

    if (!url) {
      if (this.artUrl !== null || !this.artGrid) {
        this.artUrl = null;
        this.useArtGrid(fallbackArt());
      }
      return;
    }
    if (this.artFailed.has(url)) {
      if (this.artUrl !== null || !this.artGrid) {
        this.artUrl = null;
        this.useArtGrid(fallbackArt());
      }
      return;
    }

    const cached = this.artCache.get(url);
    if (cached) {
      this.artPending = null;
      this.artUrl = url;
      this.useArtGrid(cached);
      return;
    }

    void (async () => {
      try {
        const pixels = await fetchArtGrid(this.client.tab, url, 480, 240);
        if (seq !== this.artSeq) return;
        if (!pixels) {
          this.artFailed.add(url);
          this.artUrl = null;
          this.useArtGrid(fallbackArt());
          return;
        }
        const grid = gridFromPixels(pixels);
        this.artCache.set(url, grid);
        if (this.artCache.size > 4) {
          const oldest = this.artCache.keys().next().value;
          if (oldest !== undefined) this.artCache.delete(oldest);
        }
        this.artUrl = url;
        this.useArtGrid(grid);
      } catch {
        if (seq !== this.artSeq) return;
        this.artFailed.add(url);
        this.artUrl = null;
        this.useArtGrid(fallbackArt());
      } finally {
        if (seq === this.artSeq) this.artPending = null;
      }
    })();
  }

  /** Swap in cover art and keep the cold-start visualizer guess current. */
  private useArtGrid(grid: ArtGrid) {
    this.artGrid = grid;
    this.scene.setGrid(grid);
    if (this.autoVis && !this.director.decided) {
      const cold = artPrior(grid);
      this.director.updateCold(cold);
      this.scene.setMode(cold, { morph: true, duration: 1 });
    }
  }

  /** A new track: start from the cover, then let the sections take over. */
  private startVisTrack() {
    const cold = artPrior(this.artGrid);
    this.director.reset(cold, Date.now() / 1000);
    this.lastVisAt = 0;
    if (this.autoVis) this.scene.setMode(cold, { morph: true, duration: 1.2 });
  }

  private feedVisualizer(dt: number, now: number) {
    const p = this.probe;
    if (!p?.playing || !p.freq) return;
    this.director.observe(this.scene.bands, dt);
    if (!this.autoVis) return;
    if (now - this.lastVisAt < 400) return;
    this.lastVisAt = now;
    const decision = this.director.decide(now / 1000, {
      position: this.elapsed,
      duration: this.duration,
    });
    if (!decision) return;
    const before = this.scene.modeId;
    this.scene.setMode(decision.mode, {
      morph: true,
      duration: decision.duration,
      onBeat: decision.onBeat,
    });
    if (decision.mode !== before) {
      this.setStatus(`auto: ${this.scene.modeName}`, 'ok');
    }
  }

  private toggleAutoVisualizer() {
    this.autoVis = !this.autoVis;
    if (this.autoVis) {
      this.director.resume(this.scene.modeId, Date.now() / 1000);
      this.setStatus(`auto: ${this.scene.modeName}`, 'ok');
    } else {
      this.setStatus(`visualizer: ${this.scene.modeName} (manual)`, 'ok');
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

  private action(label: string | (() => string), fn: () => Promise<unknown>): Promise<void> {
    const run = async () => {
      this.busy = true;
      try {
        await fn();
        this.setStatus(typeof label === 'function' ? label() : label, 'ok');
        this.probe = await probePlayer(this.client.tab).catch(() => this.probe);
        this.lastQueueAt = 0;
      } catch (e) {
        this.setStatus(e instanceof Error ? e.message : String(e), 'alert');
      } finally {
        this.busy = false;
      }
    };
    const next = this.actionChain.then(run, run);
    this.actionChain = next.catch(() => {});
    return next;
  }

  // ------------------------------------------------------------ sync

  private startSyncIfNeeded(): boolean {
    if (this.syncOption === false) return false;
    this.startSync(this.syncOption === true);
    return true;
  }

  private startSync(force: boolean, extraArgs: string[] = []): void {
    this.syncing = true;
    this.syncBlocking = false;
    this.lastLockAt = 0;
    this.syncStartedAt = Date.now();
    const push = extraArgs.includes('--to-chrome');
    this.setStatus(
      push
        ? 'copying to Chrome…'
        : force
          ? 'syncing downloads…'
          : 'checking Chrome for new downloads…',
      'info',
    );

    // Spawn a separate process: cloning the media store blocks the event loop,
    // and it must keep running if the TUI quits.
    const entry = process.argv[1];
    const command = entry ? process.execPath : 'ytm';
    const args = entry ? [...process.execArgv, entry, 'sync'] : ['sync'];
    if (extraArgs.length) args.push(...extraArgs);
    else if (!force) args.push('--auto');

    try {
      const child = spawn(command, args, {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
      });
      this.syncChild = child;
      child.unref();
      child.on('exit', (code) => this.finishSync(code === 0));
      child.on('error', () => this.finishSync(false, true));
    } catch {
      this.finishSync(false, true);
    }
  }

  private finishSync(ok: boolean, spawnFailed = false): void {
    if (!this.running) {
      this.syncing = false;
      this.syncBlocking = false;
      this.syncChild = null;
      return;
    }
    if (!this.syncing) return;
    this.syncing = false;
    this.syncBlocking = false;
    this.syncChild = null;

    const state = readSyncState();
    const fresh = state != null && Date.parse(state.at) >= this.syncStartedAt - 5000;
    const failed = spawnFailed || state?.ok === false || (!ok && !fresh);
    const pending = state?.playerOnly ?? 0;
    const failedCount = state?.failed ?? 0;
    this.toChromePending = pending;

    // The sync may have stopped and started the player; reconnect to the new
    // browser and reload the download index.
    (this.client.tab as { reset?: () => void }).reset?.();
    this.offlineReport = null;
    this.offlineTracks = null;
    this.offlineAlbums = null;
    this.lastQueueAt = 0;
    this.error = null;

    if (state?.inventory && state.inventory.status !== 'ok') {
      this.inventoryStatus = state.inventory.status;
      this.inventoryWarning = state.inventory.summary ?? 'download inventory may have been lost';
      this.inventoryBanner = inventoryBannerText(state.inventory as unknown as InventoryAssessment);
      this.offlineProfile =
        state.inventory.warnings.find((w) => w.source === 'player')?.profile ?? this.offlineProfile;
    } else if (!failed && state) {
      this.inventoryStatus = null;
      this.inventoryWarning = null;
      this.inventoryBanner = null;
    }

    if (failed) {
      this.setStatus(`sync failed: ${state?.error ?? 'run ytm sync for details'}`, 'alert');
      return;
    }

    if (state?.inventory?.suspicious) {
      this.setStatus(
        'WARNING: download inventory may be lost — run ytm sync --status for recovery steps',
        'alert',
      );
    } else if (pending) {
      this.setStatus(
        `${pending} download${pending === 1 ? '' : 's'} waiting for Chrome` +
          (failedCount ? ` · ${failedCount} failed` : '') +
          (state?.chromeRunning
            ? ' — quit Chrome, then run ytm sync --to-chrome'
            : ' — run ytm sync to copy them to Chrome'),
        'info',
      );
    } else if (state?.pushedTracks || state?.pushedAlbums) {
      this.setStatus(
        `copied ${state.pushedTracks ?? 0} track${(state.pushedTracks ?? 0) === 1 ? '' : 's'} / ${
          state.pushedAlbums ?? 0
        } album${(state.pushedAlbums ?? 0) === 1 ? '' : 's'} to Chrome` +
          (failedCount ? ` · ${failedCount} failed` : ''),
        'ok',
      );
    } else if (this.inventoryWarning) {
      this.setStatus(this.inventoryWarning, 'info');
    } else if (state?.upToDate) {
      this.setStatus('downloads are up to date', 'ok');
    } else if (state?.tracks != null) {
      this.setStatus(
        `downloads synced — ${state.tracks} tracks / ${state.albums ?? 0} albums`,
        'ok',
      );
    } else {
      this.setStatus('downloads synced', 'ok');
    }

    if (this.offline) this.loadOffline();
    if (this.search.open) this.loadSearchSources();
    this.refreshSearch();
  }

  // ------------------------------------------------------------ offline

  private downloaded(videoId: string | null): boolean {
    return Boolean(videoId && this.offlineTracks?.has(videoId));
  }

  /** Does a search row's song/album/playlist already live in the player? */
  private isDownloadedResult(result: SearchResult): boolean {
    if (result.kind === 'song' && result.videoId) return this.downloaded(result.videoId);
    if (result.playlistId && this.offlineAlbums?.has(result.playlistId)) return true;
    return result.downloaded;
  }

  private targetDownloaded(target: DownloadTarget, result: SearchResult): boolean {
    if (target.kind === 'song') return this.downloaded(target.videoId);
    return Boolean(
      result.downloaded || (target.playlistId && this.offlineAlbums?.has(target.playlistId)),
    );
  }

  /** Is this search row's download still running? */
  private resultDownloading(result: SearchResult): boolean {
    const target = targetFromSearch(result);
    return Boolean(target && this.downloading.has(targetKey(target)));
  }

  /** Is this detail-panel track's download still running? */
  private trackDownloading(videoId: string): boolean {
    return this.downloading.has(`song:${videoId}`);
  }

  /** Record a successful download so search badges and offline mode see it now. */
  private markDownloaded(
    result: SearchResult,
    target: DownloadTarget,
    outcome: { playlistId?: string; videoId?: string },
  ) {
    const report = (this.offlineReport ??= {
      albums: [],
      tracks: [],
      counts: { albums: 0, tracks: 0 },
      named: false,
      source: 'player',
      databases: [],
    });
    this.offlineError = null;

    if (target.kind === 'song') {
      const videoId = outcome.videoId ?? target.videoId;
      this.offlineTracks ??= new Set();
      this.offlineTracks.add(videoId);
      const knownTrack = report.tracks.find((item) => item.id === videoId);
      if (!knownTrack) {
        report.tracks.push({ id: videoId, title: target.title, artist: target.artist });
        report.counts.tracks += 1;
      } else if (!knownTrack.title && target.title) {
        knownTrack.title = target.title;
        knownTrack.artist ??= target.artist;
      }
      // A search result may be a different release than the one the app
      // downloads. Only badge the exact row; the downloaded version shows up
      // as its own local row after the search refreshes.
      if (videoId === target.videoId) result.downloaded = true;
      return;
    }

    const playlistId = outcome.playlistId ?? target.playlistId;
    if (playlistId) {
      this.offlineAlbums ??= new Set();
      this.offlineAlbums.add(playlistId);
      const knownAlbum = report.albums.find((item) => item.id === playlistId);
      if (!knownAlbum) {
        report.albums.push({ id: playlistId, title: target.title, artist: target.artist });
        report.counts.albums += 1;
      } else if (!knownAlbum.title && target.title) {
        knownAlbum.title = target.title;
        knownAlbum.artist ??= target.artist;
      }
      result.playlistId ??= playlistId;
    }
    result.downloaded = true;
  }

  /** `D` on the highlighted search row (or track inside a detail panel). */
  private downloadSelected() {
    const result = this.search.results[this.search.selected];
    if (!result) return;
    const track = this.selectedTrack();
    const target = targetFromSearch(result, track);
    if (!target) {
      this.setStatus('that row has nothing to download', 'alert');
      return;
    }
    if (this.targetDownloaded(target, result)) {
      this.setStatus(`already downloaded: ${describeTarget(target)}`, 'ok');
      return;
    }
    if (this.offline) {
      this.setStatus('offline mode only shows downloads; press o to go online', 'alert');
      return;
    }

    const key = targetKey(target);
    if (this.downloading.has(key)) {
      this.setStatus(`downloading ${describeTarget(target)}…`, 'info');
      return;
    }
    this.downloading.add(key);
    const chromeOpen = chromeProfileInUse();
    let final = `saved ${describeTarget(target)}`;
    void this.action(
      () => final,
      async () => {
        const outcome = await downloadTarget(this.client, target, {
          onProgress: (state) => this.setStatus(`${describeTarget(target)}: ${state}`, 'info'),
        });
        if (!outcome.ok) throw new Error(outcome.message);
        this.markDownloaded(result, target, outcome);
        const differentVersion =
          target.kind === 'song' && Boolean(outcome.videoId) && outcome.videoId !== target.videoId;
        const base = differentVersion
          ? 'saved a matching version'
          : `saved ${describeTarget(target)}`;
        if (chromeOpen) {
          this.toChromePending += 1;
          final = `${base} · Chrome is open — will copy when it quits`;
        } else if (this.syncing) {
          final = `${base} · will copy to Chrome after the current sync`;
        } else {
          final = `${base} · copying to Chrome in the background`;
          const syncKey =
            target.kind === 'song'
              ? `song:${outcome.videoId ?? target.videoId}`
              : outcome.playlistId
                ? `album:${outcome.playlistId}`
                : targetKey(target);
          this.startSync(false, ['--to-chrome', '--only', syncKey]);
        }
        this.refreshSearch();
      },
    ).finally(() => {
      this.downloading.delete(key);
    });
  }

  /** Read the player's download store once; search and the gate share it. */
  private loadOfflineData(): Promise<boolean> {
    if (this.offlineReport) return Promise.resolve(true);
    if (this.offlinePromise) return this.offlinePromise;
    this.offlinePromise = loadOfflineLibrary(this.client, { names: true })
      .then(({ index, report }) => {
        this.offlineTracks = index.tracks;
        this.offlineAlbums = index.albums;
        this.offlineReport = report;
        this.offlineError = null;
        return true;
      })
      .catch((e) => {
        this.offlineError = e instanceof Error ? e.message : String(e);
        const warning = priorInventoryWarning(
          'player',
          this.offlineProfile ?? join(HEADLESS_PROFILE, 'Default'),
        );
        if (warning) {
          this.inventoryWarning = warning;
          this.inventoryStatus = this.inventoryStatus ?? 'unexpected-zero';
        }
        return false;
      })
      .finally(() => {
        this.offlinePromise = null;
        this.refreshSearch();
      });
    return this.offlinePromise;
  }

  private offlineCount(): string {
    const n = this.offlineReport?.counts.tracks ?? this.offlineTracks?.size ?? 0;
    return `${n} downloaded track${n === 1 ? '' : 's'}`;
  }

  /** Start with the gate on, but never leave it on when the store is unreadable. */
  private loadOffline() {
    this.setStatus('reading downloads…');
    void this.loadOfflineData().then((ok) => {
      if (!this.running) return;
      if (!ok) {
        this.offline = false;
        this.setStatus(this.offlineError ?? 'could not read downloads', 'alert');
        return;
      }
      this.offline = true;
      this.setStatus(`offline mode — ${this.offlineCount()} downloaded`, 'ok');
      this.refreshSearch();
    });
  }

  private toggleOffline() {
    if (this.offline) {
      this.offline = false;
      this.setStatus('online — anything can play', 'ok');
      this.prefetchSignature = '';
      this.planPrefetch();
      this.refreshSearch();
      return;
    }
    if (this.syncing) {
      this.offline = true;
      this.setStatus('offline mode — syncing downloads…', 'info');
      return;
    }
    if (this.offlineReport) {
      this.offline = true;
      this.setStatus(`offline mode — ${this.offlineCount()} downloaded`, 'ok');
      this.refreshSearch();
      return;
    }
    this.setStatus('reading downloads…');
    void this.loadOfflineData().then((ok) => {
      if (!this.running) return;
      if (ok) {
        this.offline = true;
        this.setStatus(`offline mode — ${this.offlineCount()} downloaded`, 'ok');
      } else {
        this.setStatus(this.offlineError ?? 'could not read downloads', 'alert');
      }
      this.refreshSearch();
    });
  }

  /** Re-run the current query when a library/download snapshot arrives. */
  private refreshSearch() {
    if (!this.search.open) return;
    if (!hasTerms(parseQuery(this.search.query))) return;
    this.search.due = Date.now();
  }

  /** Skip within the queue when offline (only downloaded rows), else ask the app. */
  private step(delta: 1 | -1) {
    const skip = () =>
      delta > 0
        ? this.action('next track', async () => {
            const nextId = (await this.client.queueAdjacentVideoId?.(1).catch(() => null)) ?? null;
            await this.crossfader.manual(nextId, () => this.client.next());
          })
        : this.action('previous track', () => this.client.previous());

    const cur = this.items.findIndex((i) => i.current);
    if (!this.offline || !this.offlineTracks || cur < 0) return void skip();

    const at = nextDownloaded(this.items, cur, delta, (id) => this.downloaded(id));
    if (at == null) {
      this.setStatus(
        `offline: no downloaded track ${delta > 0 ? 'after' : 'before'} this one`,
        'alert',
      );
      return;
    }
    const item = this.items[at];
    return void this.action(`playing ${item.title}`, async () => {
      await jumpToQueueItem(this.client.tab, item.index);
      this.follow = true;
    });
  }

  // ------------------------------------------------------------ search

  /**
   * Plan a pass over the queue, from what is playing to the end. Re-planned
   * only when the queue's contents change, so tracks appended mid-pass are
   * picked up and anything already cached is never queued.
   */
  private planPrefetch() {
    if (this.offline) return;
    const signature = this.items.map((item) => item.videoId ?? item.title).join('|');
    if (signature === this.prefetchSignature) return;
    this.prefetchSignature = signature;

    const cached = cachedSongIds();
    for (let i = queueStartIndex(this.items); i < this.items.length; i++) {
      const id = this.items[i].videoId;
      if (!id || this.prefetchDone.has(id) || this.prefetchQueued.has(id)) continue;
      if (cached.has(id)) {
        this.prefetchDone.add(id);
        continue;
      }
      if (Date.now() < (this.prefetchRetry.get(id) ?? 0)) continue;
      this.prefetchOrder.push(id);
      this.prefetchQueued.add(id);
    }
    void this.drainPrefetch();
  }

  /** One row at a time, so a long queue never floods the sources. */
  private async drainPrefetch() {
    if (this.prefetching) return;
    this.prefetching = true;
    try {
      while (this.prefetchOrder.length) {
        if (this.offline) break;
        const id = this.prefetchOrder.shift() as string;
        this.prefetchQueued.delete(id);
        if (this.prefetchDone.has(id)) continue;
        const row = this.items.find((item) => item.videoId === id);
        if (!row?.videoId) continue;
        try {
          await this.fetchRow(row);
          this.prefetchDone.add(id);
        } catch {
          // Back off; a later plan can pick it up again.
          this.prefetchRetry.set(id, Date.now() + 10 * 60_000);
        }
      }
    } finally {
      this.prefetching = false;
    }
  }

  /** The cursor moved: warm that row next, ahead of the rest of the queue. */
  private prioritizePrefetch() {
    if (this.offline) return;
    const id = this.items[this.selected]?.videoId;
    if (!id || this.prefetchDone.has(id)) return;
    if (this.prefetchQueued.has(id)) {
      const at = this.prefetchOrder.indexOf(id);
      if (at > 0) {
        this.prefetchOrder.splice(at, 1);
        this.prefetchOrder.unshift(id);
      }
    } else {
      this.prefetchOrder.unshift(id);
      this.prefetchQueued.add(id);
    }
    void this.drainPrefetch();
  }

  private async fetchRow(row: QueueItem): Promise<void> {
    const [artist, album] = (row.byline ?? '')
      .split('•')
      .map((part) => part.trim())
      .filter(Boolean);
    await songInfo(
      { videoId: row.videoId ?? undefined, title: row.title, artist, album },
      { cacheOnly: false },
    );
  }

  /** Open the info card for what the player is on right now. */
  private openInfo() {
    const target = infoTarget(this.items, this.selected, this.probe);
    if (!target) {
      this.setStatus('nothing playing', 'alert');
      return;
    }
    const [artist, album] = (target.byline ?? '')
      .split('•')
      .map((part) => part.trim())
      .filter(Boolean);
    const key = target.videoId ?? `q:${target.title ?? ''}`;
    this.info = { status: 'loading', key, queued: target.queued, scroll: 0 };
    void songInfo(
      {
        videoId: target.videoId,
        title: target.title,
        artist,
        album,
      },
      { cacheOnly: this.offline },
    )
      .then((data) => {
        if (this.info.key !== key) return;
        this.info = { status: 'ready', key, queued: target.queued, data, scroll: 0 };
      })
      .catch((e) => {
        if (this.info.key !== key) return;
        this.info = {
          status: 'error',
          key,
          queued: target.queued,
          error: e instanceof Error ? e.message : String(e),
          scroll: 0,
        };
      });
  }

  private handleInfoKey(name: string) {
    switch (infoKeyAction(name)) {
      case 'close':
        this.info = { status: 'closed', key: '', scroll: 0 };
        break;
      case 'up':
        this.info.scroll = Math.max(0, this.info.scroll - 1);
        break;
      case 'down':
        this.info.scroll += 1;
        break;
      case 'top':
        this.info.scroll = 0;
        break;
      case 'quit':
        this.stop();
        break;
      default:
        break;
    }
  }

  private openSearch() {
    this.info = { status: 'closed', key: '', scroll: 0 };
    this.scene.clearPointer();
    this.search.open = true;
    this.search.query = '';
    this.search.cursor = 0;
    this.search.results = [];
    this.search.selected = 0;
    this.search.focus = 'input';
    this.collapseDetail();
    this.search.loading = false;
    this.search.error = null;
    this.search.due = 0;
    this.search.ranQuery = '';
    this.search.seq++;
    this.loadSearchSources();
  }

  private closeSearch() {
    this.search.open = false;
    this.collapseDetail();
    this.search.due = 0;
    this.search.seq++;
    this.search.loading = false;
  }

  /** Fetch the library and downloads once; catalog calls stay per keystroke. */
  private loadSearchSources() {
    if (!this.libPromise && !this.libAlbums) {
      this.libPromise = Promise.allSettled([libraryAlbums(), libraryPlaylists()]).then(
        ([albums, playlists]) => {
          this.libAlbums = albums.status === 'fulfilled' ? albums.value : [];
          this.libPlaylists = playlists.status === 'fulfilled' ? playlists.value : [];
          this.libPromise = null;
          this.refreshSearch();
        },
      );
    }
    if (!this.syncing && !this.offlineReport) void this.loadOfflineData();
  }

  private handleSearchKey(str: string | undefined, key: Key) {
    const name = key.name ?? '';
    if (name === 'escape') {
      this.closeSearch();
      return;
    }
    if (name === 'return' || name === 'enter') {
      const result = this.search.results[this.search.selected];
      if (!result) return;
      const track = this.selectedTrack();
      this.closeSearch();
      this.playResult(track ? this.trackResult(result, track) : result);
      return;
    }
    if (name === 'up') {
      if (this.search.focus === 'input') return;
      if (this.search.track !== null) {
        if (this.search.track > 0) this.search.track--;
        else this.search.track = null;
        return;
      }
      if (this.search.selected > 0) {
        this.search.selected--;
        if (this.search.expanded) this.loadDetail(this.search.selected);
      } else {
        this.search.focus = 'input';
        this.collapseDetail();
      }
      return;
    }
    if (name === 'down') {
      if (!this.search.results.length) return;
      if (this.search.focus === 'input') {
        this.search.focus = 'results';
        this.search.selected = Math.min(this.search.selected, this.search.results.length - 1);
        this.search.track = null;
        return;
      }

      if (this.search.expanded) {
        if (this.search.track !== null) {
          const tracks = this.selectedTracks();
          if (this.search.track < tracks.length - 1) {
            this.search.track++;
            return;
          }
          // Past the last track: continue with the next search result.
          if (this.search.selected >= this.search.results.length - 1) return;
          this.search.selected++;
          this.loadDetail(this.search.selected);
          return;
        }

        if (this.search.detail?.status === 'loading') return;
        const tracks = this.selectedTracks();
        if (tracks.length) {
          this.search.track = 0;
          return;
        }
        if (this.search.selected >= this.search.results.length - 1) return;
        this.search.selected++;
        this.loadDetail(this.search.selected);
        return;
      }

      this.search.selected = Math.min(this.search.results.length - 1, this.search.selected + 1);
      this.search.track = null;
      return;
    }
    if (this.search.focus === 'input') {
      const edit = inputKey(name, key);
      if (edit) {
        this.editQuery(edit);
        return;
      }
    }
    if (name === 'right') {
      if (this.search.focus !== 'results' || !this.search.results.length) return;
      if (!this.search.expanded) {
        this.search.expanded = true;
        this.loadDetail(this.search.selected);
      }
      return;
    }
    if (name === 'left') {
      if (this.search.focus === 'results' && this.search.expanded) this.collapseDetail();
      return;
    }
    if (key.ctrl || key.meta) return;
    const ch = key.sequence ?? str ?? '';
    if (!ch || ch < ' ' || ch === '\x7f' || [...ch].length !== 1) return;
    if (this.search.focus === 'results') {
      if (ch === 'q' || ch === 'Q') this.queueSelected();
      else if (ch === 'd' || ch === 'D') this.downloadSelected();
      return;
    }
    this.setQuery(insertText({ text: this.search.query, cursor: this.search.cursor }, ch));
  }

  /** Move the cursor or edit the query; only real text changes search again. */
  private editQuery(edit: EditKey) {
    this.setQuery(editInput({ text: this.search.query, cursor: this.search.cursor }, edit));
  }

  private setQuery(next: LineInput) {
    const changed = next.text !== this.search.query;
    this.search.query = next.text;
    this.search.cursor = next.cursor;
    if (changed) this.afterQueryEdit();
  }

  private afterQueryEdit() {
    this.search.focus = 'input';
    this.collapseDetail();
    this.search.seq++;
    if (!hasTerms(parseQuery(this.search.query))) {
      this.search.results = [];
      this.search.selected = 0;
      this.search.loading = false;
      this.search.error = null;
      this.search.due = 0;
      return;
    }
    this.search.selected = 0;
    this.search.loading = true;
    this.search.error = null;
    this.search.due = Date.now() + 250;
  }

  private collapseDetail() {
    this.search.expanded = false;
    this.search.track = null;
    this.search.detail = null;
    this.search.detailSeq++;
  }

  /** Load (or reuse) the detail panel for the result at `index`. */
  private loadDetail(index: number) {
    this.search.track = null;
    const result = this.search.results[index];
    if (!result) {
      this.search.detail = null;
      return;
    }
    const key = detailKey(result);
    const seq = ++this.search.detailSeq;
    const cached = this.detailCache.get(key);
    if (cached) {
      this.search.detail = { key, status: 'ready', data: cached };
      return;
    }
    this.search.detail = { key, status: 'loading' };
    void loadSearchDetail(result, { cacheOnly: this.offline })
      .then((data) => {
        if (this.detailCache.size >= 100) {
          const oldest = this.detailCache.keys().next().value;
          if (oldest) this.detailCache.delete(oldest);
        }
        this.detailCache.set(key, data);
        if (seq !== this.search.detailSeq) return;
        if (!this.search.expanded || this.search.detail?.key !== key) return;
        this.search.detail = { key, status: 'ready', data };
      })
      .catch((e) => {
        if (seq !== this.search.detailSeq) return;
        if (!this.search.expanded || this.search.detail?.key !== key) return;
        this.search.detail = {
          key,
          status: 'error',
          error: e instanceof Error ? e.message : String(e),
        };
      });
  }

  private selectedDetail(): SearchDetail | null {
    const result = this.search.results[this.search.selected];
    const detail = this.search.detail;
    if (!result || !detail || detail.status !== 'ready' || detail.key !== detailKey(result)) {
      return null;
    }
    return detail.data ?? null;
  }

  private selectedTracks(): DetailTrack[] {
    return this.selectedDetail()?.tracks ?? [];
  }

  private selectedTrack(): DetailTrack | null {
    if (this.search.track === null) return null;
    return this.selectedTracks()[this.search.track] ?? null;
  }

  /** A playable search result for one track under an album/playlist. */
  private trackResult(parent: SearchResult, track: DetailTrack): SearchResult {
    return {
      kind: 'song',
      title: track.title,
      byline: track.artist ?? parent.byline,
      meta: track.duration ?? '',
      videoId: track.videoId,
      downloaded: this.downloaded(track.videoId),
      library: false,
      score: 0,
    };
  }

  private async runSearch() {
    const query = this.search.query.trim();
    const parsed = parseQuery(query);
    const seq = ++this.search.seq;
    if (!hasTerms(parsed)) {
      this.search.results = [];
      this.search.loading = false;
      this.search.error = null;
      return;
    }
    this.search.loading = true;
    this.search.error = null;

    const local = localResults(
      { downloads: this.offlineReport, albums: this.libAlbums, playlists: this.libPlaylists },
      query,
      this.offline,
    );

    let catalog: SearchResult[] = [];
    if (!this.offline) {
      // A kind filter asks only for that kind, and for more of it.
      const ask = catalogQuery(parsed);
      const limit = parsed.kind ? MAX_RESULTS : 12;
      const want = (kind: ResultKind) => !parsed.kind || parsed.kind === kind;
      const [songs, albums, playlists] = await Promise.allSettled([
        want('song') ? searchSongs(ask, limit) : Promise.resolve([]),
        want('album') ? searchAlbums(ask, limit) : Promise.resolve([]),
        want('playlist') ? searchPlaylists(ask, limit) : Promise.resolve([]),
      ]);
      catalog = catalogResults(
        songs.status === 'fulfilled' ? songs.value : [],
        albums.status === 'fulfilled' ? albums.value : [],
        playlists.status === 'fulfilled' ? playlists.value : [],
      );
      if (!catalog.length) {
        const failed = [songs, albums, playlists].find((r) => r.status === 'rejected');
        if (failed?.status === 'rejected') {
          this.search.error =
            failed.reason instanceof Error ? failed.reason.message : String(failed.reason);
        }
      }
    }
    if (seq !== this.search.seq) return;

    const results = mergeAndRank([...catalog, ...local], query);
    for (const result of results) {
      if (this.isDownloadedResult(result)) result.downloaded = true;
    }
    const sameQuery = this.search.ranQuery === query;
    this.search.results = results;
    this.search.ranQuery = query;
    this.search.selected = sameQuery
      ? Math.max(0, Math.min(this.search.selected, results.length - 1))
      : 0;
    if (!results.length) {
      this.search.focus = 'input';
      this.collapseDetail();
    } else if (this.search.expanded) {
      const result = results[this.search.selected];
      if (!result || this.search.detail?.key !== detailKey(result)) {
        this.loadDetail(this.search.selected);
      }
    }
    this.search.loading = false;
  }

  private playResult(result: SearchResult) {
    if (this.offline && !result.downloaded) {
      this.setStatus(`offline: ${result.title} is not downloaded`, 'alert');
      return;
    }

    // Offline rows are already in the local store and carry the exact video or
    // playlist id. Start them directly: page menus and app search need network
    // results, take many seconds when those are stale, and can pick another row.
    if (this.offline) {
      void this.action(`playing ${result.title}`, async () => {
        await this.playDirect(result);
        this.follow = true;
      });
      return;
    }

    // Preserve what is already queued: insert the selection after the current
    // item, then skip to it. With an empty queue there is nothing to keep.
    if (this.items.length > 0) {
      void this.action(`playing ${result.title}`, async () => {
        if (!(await this.queueAfterCurrent(result))) {
          throw new Error(`could not queue "${result.title}" after the current track`);
        }
        const nextId = (await this.client.queueAdjacentVideoId?.(1).catch(() => null)) ?? null;
        await this.crossfader.manual(nextId, () => this.client.next());
        this.follow = true;
      });
      return;
    }

    void this.action(`playing ${result.title}`, async () => {
      await this.playDirect(result);
      this.follow = true;
    });
  }

  private async playDirect(result: SearchResult): Promise<void> {
    if (result.kind === 'song') {
      if (!result.videoId) throw new Error(`no video id for "${result.title}"`);
      await this.client.playVideo(result.videoId);
      return;
    }
    const playlistId =
      result.playlistId ?? (result.browseId ? await albumPlaylistId(result.browseId) : undefined);
    if (!playlistId) throw new Error(`no playlist id for "${result.title}"`);
    await this.client.playPlaylist(playlistId);
  }

  /** Queue the highlighted result without leaving the search overlay. */
  private queueSelected() {
    const result = this.search.results[this.search.selected];
    if (!result) return;
    const track = this.selectedTrack();
    const target = track ? this.trackResult(result, track) : result;
    if (this.offline && !target.downloaded) {
      this.setStatus(`offline: ${target.title} is not downloaded`, 'alert');
      return;
    }
    const job = this.addPendingQueue(target);
    // Show the row and the "queued" status straight away; the browser menu
    // action runs in the background and the optimistic row is reconciled once
    // the real queue contains it (or removed if the action fails).
    this.setStatus(`queued ${target.title}`, 'ok');
    void this.action(`queued ${target.title}`, async () => {
      try {
        await this.queueOnly(target);
        const items = await this.client.queueItems().catch(() => null);
        if (items) {
          this.applyQueueItems(items);
          this.lastQueueAt = Date.now();
        }
      } finally {
        this.pendingQueue = this.pendingQueue.filter((item) => item.id !== job.id);
      }
    });
  }

  /** Rows shown in the queue pane: the real queue followed by pending adds. */
  private visibleQueueItems(): QueueItem[] {
    if (!this.pendingQueue.length) return this.items;
    return [...this.items, ...this.pendingQueue.flatMap((job) => job.rows)];
  }

  private detailQueueRows(tracks: DetailTrack[], parent: SearchResult): QueueItem[] {
    const byline = primaryByline(parent.byline) || parent.byline;
    return tracks.map((track) => ({
      index: -1,
      title: track.title,
      byline: track.artist ?? byline,
      length: track.duration ?? null,
      current: false,
      videoId: track.videoId,
      pending: true,
    }));
  }

  /**
   * Add optimistic rows for a queue action. Cached album/playlist tracks are
   * used when present; otherwise a single placeholder is shown and expanded
   * as soon as the detail lookup arrives.
   */
  private addPendingQueue(result: SearchResult): PendingQueueJob {
    const job: PendingQueueJob = { id: ++this.pendingQueueSeq, rows: [] };
    if (result.kind === 'song') {
      job.rows = [
        {
          index: -1,
          title: result.title,
          byline: primaryByline(result.byline) || result.byline,
          length: result.meta || null,
          current: false,
          videoId: result.videoId ?? null,
          pending: true,
        },
      ];
    } else {
      const key = detailKey(result);
      const detail =
        this.detailCache.get(key) ??
        (this.search.detail?.key === key && this.search.detail.status === 'ready'
          ? this.search.detail.data
          : undefined);
      if (detail?.tracks.length) {
        job.rows = this.detailQueueRows(detail.tracks, result);
      } else {
        job.rows = [
          {
            index: -1,
            title: result.title,
            byline: primaryByline(result.byline) || result.byline,
            length: null,
            current: false,
            videoId: null,
            pending: true,
          },
        ];
        void loadSearchDetail(result, { cacheOnly: this.offline })
          .then((data) => {
            if (!data.tracks.length) return;
            if (!this.detailCache.has(key)) {
              if (this.detailCache.size >= 100) {
                const oldest = this.detailCache.keys().next().value;
                if (oldest) this.detailCache.delete(oldest);
              }
              this.detailCache.set(key, data);
            }
            const live = this.pendingQueue.find((item) => item.id === job.id);
            if (live) live.rows = this.detailQueueRows(data.tracks, result);
          })
          .catch(() => {
            /* keep the album placeholder */
          });
      }
    }
    this.pendingQueue.push(job);
    return job;
  }

  /** Append a result to the end of the queue; current playback keeps going. */
  private async queueOnly(result: SearchResult): Promise<void> {
    if (this.offline && !result.downloaded) {
      throw new Error(`offline: ${result.title} is not downloaded`);
    }
    const byline = primaryByline(result.byline);

    // Albums and playlists have their own page with an unambiguous menu.
    if (result.kind !== 'song') {
      const browseId = this.browseIdFor(result);
      if (browseId && (await this.client.queueAddPage(result.title, byline, browseId)).added) {
        return;
      }
    }

    const query = [result.title, byline].filter(Boolean).join(' ');
    if (!(await this.client.searchPage(query))) {
      throw new Error(`could not find "${result.title}"`);
    }

    const match = { title: result.title, artist: byline, kind: result.kind };
    const selectors =
      result.kind === 'song'
        ? ['ytmusic-responsive-list-item-renderer', 'ytmusic-two-row-item-renderer']
        : ['ytmusic-two-row-item-renderer', 'ytmusic-responsive-list-item-renderer'];
    for (const selector of selectors) {
      if ((await this.client.queueAddRow(selector, match)).added) return;
    }
    throw new Error(`could not queue "${result.title}"`);
  }

  /** Browse id for an album or playlist result, ready for a page action. */
  private browseIdFor(result: SearchResult): string | undefined {
    if (result.kind === 'album') {
      return result.browseId ?? (result.playlistId ? `VL${result.playlistId}` : undefined);
    }
    if (result.kind === 'playlist') {
      return result.playlistId ? `VL${result.playlistId}` : result.browseId;
    }
    return undefined;
  }

  /** Search for the result and use the app's "Play next" queue action. */
  private async queueAfterCurrent(result: SearchResult): Promise<boolean> {
    const byline = primaryByline(result.byline);

    // Albums and playlists have their own page with an unambiguous menu.
    if (result.kind !== 'song') {
      const browseId = this.browseIdFor(result);
      if (browseId && (await this.client.playNextPage(result.title, byline, browseId)).added) {
        return true;
      }
    }

    const query = [result.title, byline].filter(Boolean).join(' ');
    if (!(await this.client.searchPage(query))) return false;

    const match = { title: result.title, artist: byline, kind: result.kind };
    const selectors =
      result.kind === 'song'
        ? ['ytmusic-responsive-list-item-renderer', 'ytmusic-two-row-item-renderer']
        : ['ytmusic-two-row-item-renderer', 'ytmusic-responsive-list-item-renderer'];
    for (const selector of selectors) {
      const res = await this.client.playNextRow(selector, match);
      if (res.added) return true;
    }
    return false;
  }

  private handleKey(str: string | undefined, key: Key | undefined) {
    if (!key) return;
    if (key.ctrl && key.name === 'c') {
      this.stop();
      return;
    }
    if (this.search.open) {
      this.handleSearchKey(str, key);
      return;
    }
    if (this.info.status !== 'closed') {
      this.handleInfoKey(key.name ?? str ?? '');
      return;
    }
    const name = key.name ?? str ?? '';
    if (name === 'q') {
      this.stop();
      return;
    }
    if (name === '/' || str === '/') {
      this.openSearch();
      return;
    }
    if (this.busy) return;
    const p = this.probe;

    switch (name) {
      case 'space':
        void this.action(p?.playing ? 'paused' : 'playing', () => this.client.toggle());
        break;
      case 'n':
        this.step(1);
        break;
      case 'p':
        this.step(-1);
        break;
      case 'left':
        void this.seekBy(-5);
        break;
      case 'right':
        void this.seekBy(5);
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
        const at = Math.max(queueStartIndex(this.items), this.selected);
        const item = this.items[at];
        if (!item) break;
        if (this.offline && !this.downloaded(item.videoId)) {
          this.setStatus(`offline: ${item.title} is not downloaded`, 'alert');
          break;
        }
        void this.action(`playing ${item.title}`, async () => {
          await jumpToQueueItem(this.client.tab, item.index);
          this.follow = true;
        });
        break;
      }
      case 'backspace':
        this.removeQueueSelection();
        break;
      case 'o':
        this.toggleOffline();
        break;
      case 'v':
        this.autoVis = false;
        this.setStatus(`visualizer: ${this.scene.cycleMode(key.shift ? -1 : 1)} (manual)`, 'ok');
        break;
      case 'a':
        this.toggleAutoVisualizer();
        break;
      case 'i':
        this.openInfo();
        break;
      default:
        break;
    }
  }

  /** Seek to the timeline column under the mouse and keep scrubbing on drag. */
  private scrubAt(column: number, final: boolean) {
    const duration = this.duration;
    if (duration == null) return;
    const target = timelinePosition(column, this.w, duration);
    this.seekAnchor = target;
    this.seekAnchorAt = Date.now();
    this.baseT = target;
    this.baseAt = Date.now();
    this.scrubTarget = target;
    this.setStatus(`seek ${clock(target)}`, 'info');
    if (final) {
      void this.flushScrub(true);
    } else if (!this.scrubRunning && Date.now() - this.lastScrubSeek >= 50) {
      void this.flushScrub(false);
    }
  }

  private async flushScrub(final: boolean) {
    if (this.scrubRunning) return;
    this.scrubRunning = true;
    try {
      while (this.scrubTarget !== null) {
        if (!final) {
          const wait = 50 - (Date.now() - this.lastScrubSeek);
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        }
        const target = this.scrubTarget;
        this.scrubTarget = null;
        this.lastScrubSeek = Date.now();
        await this.client.seek(target);
      }
      this.probe = await probePlayer(this.client.tab).catch(() => this.probe);
    } catch (e) {
      this.seekAnchor = null;
      this.setStatus(e instanceof Error ? e.message : String(e), 'alert');
    } finally {
      this.scrubRunning = false;
      if (this.scrubTarget !== null) void this.flushScrub(false);
    }
  }

  private seekBy(delta: number) {
    if (this.duration == null) return;
    // Accumulate presses while a seek is in flight instead of dropping them.
    this.seekQueue += delta;
    if (!this.seekRunning) void this.applySeekQueue();
  }

  private async applySeekQueue() {
    if (this.seekRunning) return;
    this.seekRunning = true;
    try {
      while (this.seekQueue !== 0) {
        const step = this.seekQueue;
        this.seekQueue = 0;
        const duration = this.duration;
        if (duration == null) break;
        const base =
          this.seekAnchor !== null && Date.now() - this.seekAnchorAt < 1500
            ? this.seekAnchor
            : this.elapsed;
        const target = seekPosition(base, step, duration);
        this.seekAnchor = target;
        this.seekAnchorAt = Date.now();
        // Move the displayed clock immediately; the player bar follows.
        this.baseT = target;
        this.baseAt = Date.now();
        await this.client.seek(target);
        this.setStatus(`seek ${step > 0 ? '+' : ''}${step}s`, 'ok');
      }
      this.probe = await probePlayer(this.client.tab).catch(() => this.probe);
    } catch (e) {
      this.seekAnchor = null;
      this.setStatus(e instanceof Error ? e.message : String(e), 'alert');
    } finally {
      this.seekRunning = false;
      if (this.seekQueue !== 0) void this.applySeekQueue();
    }
  }

  private move(delta: number) {
    if (!this.items.length) return;
    this.selected = moveQueueSelection(this.items, this.selected, delta);
    // Browsing away pauses auto-follow; coming back to the current row resumes it.
    this.follow = Boolean(this.items[this.selected]?.current);
    // Warm whatever the user just highlighted, ahead of the rest of the queue.
    this.prioritizePrefetch();
  }

  /** Remove the highlighted queue row. */
  private removeQueueSelection() {
    if (!this.items.length) return;
    const item = this.items[Math.max(queueStartIndex(this.items), this.selected)];
    if (!item || item.pending) return;
    let removed = 0;
    void this.action(
      () => `removed ${removed} from queue`,
      async () => {
        const res = await this.client.removeQueueItems([item.index]);
        if (res.removed <= 0) throw new Error('could not remove from the queue');
        removed = res.removed;
        const items = await this.client.queueItems().catch(() => null);
        if (items) {
          this.applyQueueItems(items);
          this.lastQueueAt = Date.now();
        }
      },
    );
  }

  /** First queue row worth drawing: what is playing now, not what has played. */
  private queueStart(): number {
    return queueStartIndex(this.items);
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
      this.canvas.text(
        1,
        Math.floor(h / 2),
        truncate('terminal too small — need 44x11', w - 2),
        fg(THEME.alert),
      );
      this.flush();
      return;
    }

    this.drawHeader();
    this.drawBody();
    this.drawFooter();
    if (this.search.open) this.drawSearchModal();
    else if (this.info.status !== 'closed') this.drawInfoCard();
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
    const dur = total ? `${clock(this.elapsed)} / ${clock(total)}` : (p?.time ?? '');
    const right = `${icon} ${dur}`.trim();
    // A filled mode pill after the clock: always visible, not another dim badge.
    const mode = this.offline ? ' OFFLINE ' : ' ONLINE ';
    const modeColor = this.offline ? THEME.alert : THEME.ok;
    const modeX = w - textWidth(mode) - 1;
    const rightX = modeX - textWidth(right) - 1;
    const titleMax = Math.max(8, rightX - 4);

    this.canvas.text(0, 0, ' ♪ ', fg(THEME.violet, { bold: true }));
    this.canvas.text(3, 0, truncate(title, titleMax), fg(THEME.amberBright, { bold: true }));
    this.canvas.text(modeX, 0, mode, { fg: '#1b1510', bg: modeColor, bold: true });
    this.canvas.text(rightX, 0, right, fg(THEME.muted));

    const parts = (p?.byline ?? '').split(' • ');
    const meta = [parts[0], parts[1]].filter(Boolean).join(' · ');
    const badges: string[] = [`${this.autoVis ? 'AUTO' : 'VIS'} ${this.scene.modeId}`];
    if (this.syncing) badges.push(this.syncBlocking ? 'SYNCING' : 'CHECKING');
    if (p?.shuffle && !/off/i.test(p.shuffle) && p.shuffle !== 'Shuffle') badges.push('SHUF');
    if (p?.repeat && /all|one/i.test(p.repeat))
      badges.push(p.repeat.includes('one') ? 'REP1' : 'REP ALL');
    const loop = loopBadge(p?.loopA ?? null, p?.loopB ?? null, clock);
    if (loop) badges.push(loop);
    if (p?.muted) badges.push('MUTED');
    if (this.toChromePending > 0) badges.push(`↑ ${this.toChromePending} TO CHROME`);
    if (
      this.inventoryStatus === 'unexpected-zero' ||
      this.inventoryStatus === 'unexpected-loss' ||
      this.inventoryStatus === 'read-error' ||
      this.inventoryStatus === 'corrupt'
    ) {
      badges.push('⚠ DOWNLOADS LOST?');
    }
    if (p && this.tapOff && p.hasVideo && p.playing) badges.push('NO AUDIO TAP');
    const badgeText = badges.join('  ');
    this.canvas.text(3, 2, truncate(meta, Math.max(8, w - badgeText.length - 8)), fg(THEME.muted));
    if (badgeText) this.canvas.text(w - badgeText.length - 1, 2, badgeText, fg(THEME.amberDim));

    this.drawProgress(PROGRESS_ROW);
    this.drawBanner(4);
  }

  private drawProgress(row: number) {
    const w = this.w;
    const total = this.duration;
    if (!total) {
      this.canvas.hline(0, row, w, '─', fg(THEME.faint, { dim: true }));
      return;
    }
    const p = this.probe;
    const cells = timelineCells(w, this.elapsed, total, p?.loopA ?? null, p?.loopB ?? null);
    const span = Math.max(1, w);
    cells.forEach((cell, x) => {
      let style;
      switch (cell.kind) {
        case 'played':
          style = fg(lerpHex(THEME.ember, THEME.amber, x / span));
          break;
        case 'loopPlayed':
          style = fg(lerpHex(THEME.violetDim, THEME.violet, x / span), { bold: true });
          break;
        case 'loopRest':
          style = fg(THEME.violet);
          break;
        case 'markA':
        case 'markB':
          // A waiting loop (start only) shows a dimmer start marker.
          style = fg(p?.loopB == null ? THEME.violet : '#d9c8ff', { bold: true });
          break;
        case 'head':
          style = fg(THEME.amberBright, { bold: true });
          break;
        case 'headA':
        case 'headB':
          // Playhead on a loop marker: the marker's thin bar in the playhead's colour.
          style = fg(THEME.amberBright, { bold: true });
          break;
        default:
          style = fg(THEME.faint, { dim: true });
      }
      this.canvas.set(x, row, cell.ch, style);
    });
  }

  private drawBanner(row: number) {
    let msg: string | null = null;
    let color: string = THEME.alert;
    if (this.syncing) {
      msg = this.syncBlocking
        ? '↻ syncing downloads in the background'
        : '↻ checking Chrome for new downloads';
      color = THEME.amberDim;
    } else if (this.error) {
      msg = `! ${this.error}`;
    } else if (this.inventoryBanner) {
      msg = `! ${this.inventoryBanner}`;
    } else if (this.inventoryWarning) {
      msg = `! ${this.inventoryWarning}`;
    } else if (this.offline) {
      msg = 'OFFLINE mode · downloads only · press o to go online';
      color = THEME.alert;
    } else if (this.stalled) {
      msg = '◌ buffering — connection looks slow';
      color = THEME.muted;
    }
    if (!msg) return;
    this.canvas.text(2, row, truncate(msg, this.w - 4), fg(color, { dim: !this.error }));
  }

  private drawBody() {
    const top = BODY_TOP;
    const bh = this.h - BODY_TOP - 1;
    const w = this.w;
    if (bh <= 2) return;

    const q = this.queuePane();
    const vizW = q ? q.x - 1 : w;

    this.scene.draw(this.canvas, 0, top, vizW, bh);

    if (!q) return;
    const sepX = q.x - 1;
    this.canvas.vline(sepX, q.top, q.h, '│', fg(THEME.faint, { dim: true }));
    this.drawQueue(q.x, q.top, q.w, q.h);
  }

  /** Search as a centred box over the dimmed player. */
  private drawSearchModal() {
    this.canvas.dim(0.6);
    const { x, y, w, h } = modalRect(this.w, this.h);
    if (w < 10 || h < 5) return;
    this.canvas.clip(x, y, w, h);

    const base = '#1b1510';
    const border = fg(THEME.amber, { bg: base });
    const right = x + w - 1;
    const bottom = y + h - 1;
    this.canvas.hline(x + 1, y, w - 2, '─', border);
    this.canvas.hline(x + 1, bottom, w - 2, '─', border);
    this.canvas.vline(x, y + 1, h - 2, '│', border);
    this.canvas.vline(right, y + 1, h - 2, '│', border);
    this.canvas.set(x, y, '╭', border);
    this.canvas.set(right, y, '╮', border);
    this.canvas.set(x, bottom, '╰', border);
    this.canvas.set(right, bottom, '╯', border);
    const filters = filterLabel(parseQuery(this.search.query));
    const title = truncate(filters ? `Search · ${filters}` : 'Search', w - 6);
    this.canvas.text(x + 2, y, ` ${title} `, fg(THEME.amberBright, { bg: base, bold: true }));

    this.drawSearch(x + 1, y + 1, w - 2, h - 2);
  }

  /** The `i` card's text, already wrapped to the card's inner width. */
  private infoLines(width: number): { text: string; tone: InfoTone }[] {
    const info = this.info;
    if (info.status === 'loading') return [{ text: 'looking up credits…', tone: 'note' }];
    if (info.status === 'error') {
      return [{ text: `could not load info: ${info.error ?? 'unknown error'}`, tone: 'note' }];
    }
    const data = info.data;
    if (!data) return [{ text: 'no info', tone: 'note' }];

    const lines: { text: string; tone: InfoTone }[] = [];
    lines.push({ text: data.track.title, tone: 'title' });

    const albumBits = [
      data.album?.title ?? data.track.album,
      data.album?.year,
      data.album?.label,
    ].filter(Boolean);
    if (albumBits.length) lines.push({ text: albumBits.join(' · '), tone: 'meta' });

    const rec = data.recording;
    const recorded = formatDate(rec?.date);
    if (recorded || rec?.studio) {
      const where = rec?.studio ? ` · ${rec.studio}` : '';
      lines.push({ text: `Recorded ${recorded ?? 'date unknown'}${where}`, tone: 'meta' });
    }

    if (data.credits.length) {
      lines.push({ text: '', tone: 'note' });
      lines.push({ text: 'PERSONNEL', tone: 'section' });
      const groups = groupCredits(data.credits);
      const labels = groups.map((g) => (g.detail ? `${g.role} · ${g.detail}` : g.role));
      const roleWidth = Math.min(18, Math.max(...labels.map((l) => l.length)));
      groups.forEach((group, i) => {
        const prefix = `  ${labels[i].padEnd(roleWidth)}  `;
        const wrapped = wrapText(group.names.join(', '), Math.max(8, width - prefix.length));
        wrapped.forEach((text, row) => {
          lines.push({
            text: `${row === 0 ? prefix : ' '.repeat(prefix.length)}${text}`,
            tone: 'credit',
          });
        });
      });
    }

    if (data.notes.length) {
      lines.push({ text: '', tone: 'note' });
      lines.push({ text: 'NOTES', tone: 'section' });
      for (const note of data.notes) {
        const mark = note.kind === 'fact' ? '★' : '▸';
        for (const [row, text] of wrapText(note.text, Math.max(8, width - 4)).entries()) {
          lines.push({
            text: `  ${row === 0 ? mark : ' '} ${text}`,
            tone: note.kind === 'fact' ? 'fact' : 'meta',
          });
        }
      }
    }

    lines.push({ text: '', tone: 'note' });
    lines.push({
      text: `Sources: ${data.sources
        .map((s) => `${s.name}${s.ok ? '' : ` (${s.detail})`}`)
        .join(' · ')}`,
      tone: 'note',
    });
    return lines;
  }

  /** Full-screen-adjacent card over the dimmed player: credits and facts. */
  private drawInfoCard() {
    this.canvas.dim(0.6);
    const { x, y, w, h } = modalRect(this.w, this.h);
    if (w < 12 || h < 6) return;
    this.canvas.clip(x, y, w, h);

    const base = '#1b1510';
    const border = fg(THEME.amber, { bg: base });
    const right = x + w - 1;
    const bottom = y + h - 1;
    for (let row = 0; row < h; row++) this.canvas.fill(x, y + row, w, ' ', { bg: base });
    this.canvas.hline(x + 1, y, w - 2, '─', border);
    this.canvas.hline(x + 1, bottom, w - 2, '─', border);
    this.canvas.vline(x, y + 1, h - 2, '│', border);
    this.canvas.vline(right, y + 1, h - 2, '│', border);
    this.canvas.set(x, y, '╭', border);
    this.canvas.set(right, y, '╮', border);
    this.canvas.set(x, bottom, '╰', border);
    this.canvas.set(right, bottom, '╯', border);
    this.canvas.text(
      x + 2,
      y,
      this.info.queued ? ' Song info · queued ' : ' Song info ',
      fg(THEME.amberBright, { bg: base, bold: true }),
    );

    const inner = w - 4;
    const lines = this.infoLines(inner);
    const bodyH = h - 2;
    const maxScroll = Math.max(0, lines.length - bodyH);
    const scroll = Math.min(this.info.scroll, maxScroll);
    this.info.scroll = scroll;

    lines.slice(scroll, scroll + bodyH).forEach((line, i) => {
      const color =
        line.tone === 'title'
          ? THEME.amberBright
          : line.tone === 'section'
            ? THEME.amber
            : line.tone === 'fact'
              ? THEME.violet
              : line.tone === 'credit'
                ? THEME.text
                : line.tone === 'note'
                  ? THEME.faint
                  : THEME.muted;
      this.canvas.text(
        x + 2,
        y + 1 + i,
        truncate(line.text, inner),
        fg(color, { bg: base, bold: line.tone === 'title' || line.tone === 'section' }),
      );
    });

    const help = ' i/esc close · j/k scroll ';
    this.canvas.text(x + 2, bottom, help, fg(THEME.faint, { bg: base, dim: true }));
    if (lines.length > bodyH) {
      const hint = ` ${scroll + 1}-${Math.min(lines.length, scroll + bodyH)}/${lines.length} `;
      if (w > textWidth(help) + hint.length + 8) {
        this.canvas.text(right - 1 - hint.length, bottom, hint, fg(THEME.muted, { bg: base }));
      }
    }
  }

  /** Lines shown under an expanded result. */
  private detailRows(result: SearchResult): DetailRow[] {
    const detail = this.search.detail;
    if (!detail) return [];
    if (detail.status === 'loading') return [{ text: 'loading details…', tone: 'note' }];
    if (detail.status === 'error') {
      return [
        {
          text: `could not load details: ${detail.error ?? 'unknown error'}`,
          tone: 'note',
        },
      ];
    }

    const data = detail.data;
    if (!data) return [];
    const rows: DetailRow[] = data.heading.map((text) => ({ text, tone: 'meta' }));
    const flags = [result.downloaded ? 'downloaded' : '', result.library ? 'in your library' : '']
      .filter(Boolean)
      .join(' · ');
    if (flags) rows.push({ text: flags, tone: 'meta' });
    for (const line of data.lines ?? []) {
      rows.push({ text: line.text, tone: line.tone ?? 'meta' });
    }
    data.tracks.forEach((track, i) => {
      const badge = this.downloaded(track.videoId)
        ? '💾 '
        : this.trackDownloading(track.videoId)
          ? '⏳ '
          : '';
      rows.push({
        text: `${badge}${i + 1}. ${track.title}`,
        duration: track.duration,
        tone: 'track',
        trackIndex: i,
      });
    });
    return rows.length ? rows : [{ text: 'no details', tone: 'note' }];
  }

  private drawSearch(x: number, y: number, w: number, h: number) {
    if (w < 8 || h < 3) return;
    const base = '#1b1510';
    for (let r = 0; r < h; r++) this.canvas.fill(x, y + r, w, ' ', { bg: base });

    const s = this.search;
    const parsed = parseQuery(s.query);
    const searching = hasTerms(parsed);
    const waitingDownloads = this.offline && !this.offlineReport && !this.offlineError;
    const busy = s.loading || waitingDownloads;

    const status = this.syncing
      ? this.syncBlocking
        ? 'syncing downloads…'
        : 'checking downloads…'
      : busy
        ? 'searching…'
        : searching
          ? `${s.results.length} result${s.results.length === 1 ? '' : 's'}`
          : '';
    const statusW = status ? textWidth(status) + 1 : 0;

    const chars = [...s.query];
    const room = Math.max(4, w - 4 - statusW);
    const cursor = Math.max(0, Math.min(chars.length, s.cursor));
    const skipped = scrollStart(chars, cursor, room, textWidth);

    this.canvas.text(x + 1, y, '/', fg(THEME.amber, { bold: true, bg: base }));
    // Filter words (s:, a:, p:, @artist) light up as they are recognised.
    const inputEnd = x + 3 + room;
    const editing = s.focus === 'input';
    let colX = x + 3;
    for (let i = skipped; i < chars.length; i++) {
      const cw = textWidth(chars[i]);
      if (colX + cw > inputEnd) break;
      const filter = parsed.spans.some((sp) => i >= sp.start && i < sp.end);
      // The cursor sits on a letter as a solid block, like a terminal's.
      const style: Style =
        editing && i === cursor
          ? { fg: base, bg: THEME.amberBright, bold: filter }
          : filter
            ? fg(THEME.amber, { bg: base, bold: true })
            : { fg: THEME.text, bg: base };
      this.canvas.text(colX, y, chars[i], style);
      colX += cw;
    }
    if (editing && cursor >= chars.length && colX < inputEnd) {
      this.canvas.text(colX, y, '▌', fg(THEME.amberBright, { bg: base }));
    }
    if (status) {
      this.canvas.text(x + w - statusW, y, status, fg(THEME.faint, { bg: base }));
    }

    const choose =
      s.focus === 'results'
        ? s.track !== null
          ? '↑↓ tracks · ← close · enter play · q queue · D download · esc close'
          : s.expanded
            ? '↑↓ choose · ← close · enter play · q queue · D download · esc close'
            : '↑↓ choose · → details · enter play · q queue · D download · esc close'
        : '↓ choose · enter play · esc close';
    const hint = s.error
      ? `! ${s.error}`
      : this.offline && this.offlineError
        ? `! ${this.offlineError}`
        : this.offline
          ? `offline · ${choose}`
          : choose;
    this.canvas.text(
      x + 1,
      y + 1,
      truncate(hint, w - 2),
      s.error || (this.offline && this.offlineError)
        ? fg(THEME.alert, { bg: base })
        : fg(THEME.faint, { bg: base, dim: true }),
    );

    const rows = h - 2;
    if (rows < 1) return;

    if (!searching) {
      const help: [string, string][] = [
        [
          parsed.kind
            ? `Type to search ${filterLabel(parsed).toLowerCase()}.`
            : 'Type to search songs, albums and playlists.',
          THEME.muted,
        ],
        [
          'enter plays right away — ↓ then → for details, q to queue only, D to download.',
          THEME.faint,
        ],
        ['', THEME.faint],
        ['Filters:  s: songs   a: albums   p: playlists   @artist', THEME.amberDim],
        ['e.g.  a: @miles davis   ·   s: so what @miles   ·   p: late night jazz', THEME.faint],
      ];
      help.slice(0, rows).forEach(([line, color], i) => {
        this.canvas.text(
          x + 1,
          y + 2 + i,
          truncate(line, w - 2),
          fg(color, { bg: base, dim: color === THEME.faint }),
        );
      });
      return;
    }

    if (!s.results.length) {
      const msg = waitingDownloads
        ? 'reading downloads…'
        : busy
          ? `searching “${s.query.trim()}”…`
          : `no matches for “${s.query.trim()}”`;
      this.canvas.text(
        x + 1,
        y + 2,
        truncate(msg, w - 2),
        fg(busy ? THEME.muted : THEME.faint, { bg: base }),
      );
      return;
    }

    const compact = w < 56;
    const detail = s.expanded ? this.detailRows(s.results[s.selected]) : [];
    const trackSelected =
      s.track !== null && detail.some((line) => line.trackIndex === s.track) ? s.track : null;
    const heights = s.results.map(
      (_, i) => 1 + (s.expanded && i === s.selected ? detail.length : 0),
    );
    const totalRows = heights.reduce((sum, n) => sum + n, 0);
    const before = heights.slice(0, s.selected).reduce((sum, n) => sum + n, 0);
    const trackRow =
      trackSelected === null ? -1 : detail.findIndex((line) => line.trackIndex === trackSelected);
    const selectedRow = before + (trackRow >= 0 ? 1 + trackRow : 0);
    const topRow = Math.max(
      0,
      Math.min(Math.max(0, totalRows - rows), selectedRow - Math.floor(rows / 2)),
    );
    let skip = topRow;
    let r = 0;

    for (let i = 0; i < s.results.length && r < rows; i++) {
      const item = s.results[i];
      const isSel = i === s.selected && trackSelected === null;
      if (skip > 0) skip--;
      else {
        this.drawSearchRow(x, w, y + 2 + r, item, isSel, compact);
        r++;
      }

      if (!s.expanded || i !== s.selected) continue;
      for (const line of detail) {
        if (r >= rows) break;
        if (skip > 0) {
          skip--;
          continue;
        }
        const lineSel = line.trackIndex !== undefined && line.trackIndex === trackSelected;
        this.drawSearchDetailRow(x, w, y + 2 + r, line, lineSel);
        r++;
      }
    }
  }

  private drawSearchRow(
    x: number,
    w: number,
    rowY: number,
    item: SearchResult,
    isSel: boolean,
    compact: boolean,
  ) {
    const rowBg = isSel ? '#33281c' : '#1b1510';
    if (isSel) this.canvas.fill(x, rowY, w, ' ', { bg: rowBg });

    this.canvas.text(
      x,
      rowY,
      isSel ? '▸' : ' ',
      fg(isSel ? THEME.amberBright : THEME.faint, { bg: rowBg }),
    );

    const tag = item.kind === 'song' ? 'SONG' : item.kind === 'album' ? 'ALBUM' : 'PLAYLIST';
    const tagColor =
      item.kind === 'song' ? THEME.amber : item.kind === 'album' ? THEME.violet : THEME.ok;
    const tagText = compact ? tag[0] : tag.padEnd(8);
    this.canvas.text(x + 2, rowY, tagText, fg(tagColor, { bg: rowBg, bold: isSel, dim: !isSel }));

    const left = x + 2 + textWidth(tagText) + 1;
    // Reserve the floppy's columns on every row so titles stay aligned.
    const badgeW = 3;
    const titleX = left + badgeW;
    const source = item.library ? 'LIB' : '';
    const meta = [source, item.meta].filter(Boolean).join('  ');
    const metaW = meta ? textWidth(meta) + 1 : 1;
    const rightX = x + w - metaW;
    const titleMax = Math.max(4, rightX - titleX - 1);
    const title = truncate(item.title, titleMax);
    if (item.downloaded) {
      this.canvas.text(left, rowY, '💾', fg(THEME.ok, { bg: rowBg }));
    } else if (this.resultDownloading(item)) {
      this.canvas.text(left, rowY, '⏳', fg(THEME.amber, { bg: rowBg }));
    }
    this.canvas.text(titleX, rowY, title, {
      fg: THEME.text,
      bg: rowBg,
      bold: isSel,
    });

    const used = titleX + textWidth(title);
    const bylineRoom = rightX - used - 3;
    if (bylineRoom > 3) {
      this.canvas.text(used, rowY, ' · ', fg(THEME.faint, { bg: rowBg }));
      this.canvas.text(
        used + 3,
        rowY,
        truncate(item.byline, bylineRoom),
        fg(THEME.muted, { bg: rowBg, dim: !isSel }),
      );
    }

    if (meta) {
      this.canvas.text(
        rightX,
        rowY,
        meta,
        fg(item.library ? THEME.violet : THEME.faint, {
          bg: rowBg,
          dim: !isSel,
        }),
      );
    }
  }

  private drawSearchDetailRow(x: number, w: number, rowY: number, row: DetailRow, isSel: boolean) {
    const bg = isSel ? '#33281c' : '#241c13';
    this.canvas.fill(x, rowY, w, ' ', { bg });
    this.canvas.text(
      x + 2,
      rowY,
      isSel ? '▸' : '│',
      fg(isSel ? THEME.amberBright : THEME.amberDim, { bg }),
    );
    const left = x + 4;
    const right = x + w - 1;
    const durW = row.duration ? textWidth(row.duration) : 0;
    const textW = Math.max(4, right - left - (durW ? durW + 1 : 0));
    const color =
      row.tone === 'track'
        ? THEME.muted
        : row.tone === 'note'
          ? THEME.faint
          : row.tone === 'fact'
            ? THEME.violet
            : THEME.text;
    this.canvas.text(
      left,
      rowY,
      truncate(row.text, textW),
      fg(isSel ? THEME.text : color, {
        bg,
        bold: isSel,
        dim: row.tone === 'note' && !isSel,
      }),
    );
    if (row.duration) {
      this.canvas.text(
        right - durW,
        rowY,
        row.duration,
        fg(isSel ? THEME.text : THEME.faint, { bg, bold: isSel }),
      );
    }
  }

  private drawQueue(x: number, y: number, w: number, h: number) {
    const items = this.visibleQueueItems();
    const start = this.queueStart();
    const shown = Math.max(0, items.length - start);
    this.canvas.text(x + 1, y, 'QUEUE', fg(THEME.amberDim, { bold: true }));
    const count = `${shown}`;
    this.canvas.text(x + w - count.length - 1, y, count, fg(THEME.faint));

    const lines = h - 1;
    if (lines < 1) return;
    // Title over artist, like a YouTube Music list; a short pane stays compact.
    const perItem = lines >= 8 ? 2 : 1;
    const rows = Math.floor(lines / perItem);
    const half = Math.floor(rows / 2);
    const maxTop = Math.max(0, shown - rows);
    const anchor = (this.follow ? items.findIndex((i) => i.current) : this.selected) - start;
    const top = Math.max(0, Math.min(maxTop, (anchor < 0 ? 0 : anchor) - half));

    for (let r = 0; r < rows; r++) {
      const i = start + top + r;
      const item = items[i];
      if (!item) break;
      const rowY = y + 1 + r * perItem;
      const isSel = i === this.selected;
      const isCur = item.current;
      const isPending = Boolean(item.pending);
      const missing = this.offline && this.offlineTracks !== null && !this.downloaded(item.videoId);
      const base =
        missing || isPending
          ? fg(THEME.faint, { dim: true })
          : isCur
            ? fg(THEME.amber, { bold: true })
            : fg(THEME.muted);
      const style: Style = isSel ? { ...base, bg: '#33281c' } : base;
      const bg = isSel ? { bg: '#33281c' } : null;

      const playMarker = isCur ? '▶' : isPending ? '…' : ' ';
      const len = item.length ?? '';
      const titleW = w - 3 - (len ? len.length + 1 : 0);
      const title = truncate(item.title, Math.max(4, titleW));
      this.canvas.fill(x, rowY, w, ' ', bg);
      this.canvas.text(x, rowY, playMarker, isCur ? { fg: THEME.amber, bold: true, ...bg } : style);
      this.canvas.text(x + 1, rowY, title, style);
      if (len) this.canvas.text(x + w - len.length - 1, rowY, len, isSel ? style : fg(THEME.faint));

      if (perItem === 1) continue;
      const artist = primaryByline(item.byline) || item.byline || '';
      if (!artist) continue;
      const artistBase =
        missing || isPending
          ? fg(THEME.faint, { dim: true })
          : isCur
            ? fg(THEME.amberDim)
            : fg(THEME.faint);
      const artistStyle: Style = isSel ? { ...artistBase, bg: '#33281c' } : artistBase;
      const artistY = rowY + 1;
      this.canvas.fill(x, artistY, w, ' ', bg);
      this.canvas.text(x + 2, artistY, truncate(artist, Math.max(4, w - 3)), artistStyle);
    }
  }

  private drawFooter() {
    const y = this.h - 1;
    const w = this.w;
    let left = w >= 120 ? keys : w >= 85 ? keysMedium : keysShort;
    let right = '';

    if (Date.now() < this.statusUntil && this.status) {
      right = this.status;
      const room = Math.max(0, w - right.length - 4);
      left = truncate(left, room);
    } else if (this.syncing) {
      right = this.syncBlocking ? 'syncing downloads…' : 'checking downloads…';
    } else if (this.busy) {
      right = 'working…';
    }

    this.canvas.text(1, y, left, fg(THEME.faint, { dim: true }));
    if (right) {
      const color = this.syncing
        ? THEME.amberDim
        : this.tone === 'alert'
          ? THEME.alert
          : this.tone === 'ok'
            ? THEME.ok
            : THEME.muted;
      this.canvas.text(w - right.length - 1, y, right, fg(color));
    }
  }
}

export async function runTui(client: Client, opts: TuiOptions = {}): Promise<void> {
  const tui = new Tui(client, opts);
  await tui.run();
}
