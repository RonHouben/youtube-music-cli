/**
 * Keep YouTube Music downloads in two browser profiles in step.
 *
 * Downloads are stored per browser profile, not on YouTube's servers, so the
 * headless player and the user's Chrome cannot see each other's files. This
 * module can:
 *
 *   - import Chrome's store into the player (APFS-cloned, point-in-time),
 *   - push downloads that exist only in the player into Chrome by replaying
 *     them through the official app with Chrome quit,
 *   - and refuse to replace a player store that holds downloads Chrome lacks.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { stateDir } from './platform.js';
import {
  assessInventory,
  observeKeys,
  persistObservations,
  resetInventoryEntry,
  writeInventory,
  readInventory,
  unavailableObservation,
  type InventoryAssessment,
  type InventoryObservation,
  type InventorySource,
  type InventoryStatus,
} from './inventory.js';
import {
  HEADLESS_PROFILE,
  chromeDirInUse,
  headlessStatus,
  openProfileSession,
  startHeadless,
  stopHeadless,
} from './cdp.js';
import { chromeProfileDir, chromeUserDataDir } from './chrome-cookies.js';
import { Client } from './client.js';
import { songById } from './api.js';
import { downloadSongExact, downloadTarget } from './download.js';
import { listOffline, parseEntityKeys, parseMediaKeys, readChromeOffline } from './offline.js';

const ORIGIN = 'https_music.youtube.com_0.indexeddb';
const LOCK_VERSION = 1;

interface OriginDirs {
  leveldb: string;
  blob: string;
}

function originDirs(profileDir: string): OriginDirs {
  const base = join(profileDir, 'IndexedDB');
  return {
    leveldb: join(base, `${ORIGIN}.leveldb`),
    blob: join(base, `${ORIGIN}.blob`),
  };
}

function baseDir(): string {
  return stateDir();
}

export function syncLockPath(): string {
  return join(baseDir(), 'sync.lock');
}

export function syncStatePath(): string {
  return join(baseDir(), 'sync-state.json');
}

export interface SyncLock {
  version: number;
  pid: number;
  phase: 'checking' | 'syncing';
  at: string;
}

export interface SyncState {
  version: number;
  ok: boolean;
  upToDate?: boolean;
  albums?: number;
  tracks?: number;
  error?: string;
  /** Downloads that exist only in the player and still need a push. */
  playerOnly?: number;
  /** Downloads that exist only in Chrome and still need an import. */
  chromeOnly?: number;
  /** playerOnly + chromeOnly, for a quick badge. */
  pending?: number;
  pushedTracks?: number;
  pushedAlbums?: number;
  failed?: number;
  chromeRunning?: boolean;
  pulled?: boolean;
  forced?: boolean;
  /** Inventory-loss diagnosis (absent when the inventory is healthy). */
  inventory?: {
    status: InventoryStatus;
    suspicious: boolean;
    bothProfilesEmpty: boolean;
    summary: string | null;
    warnings: InventoryAssessment['warnings'];
    guidance: string[];
    inventoryPath: string;
  };
  /** Set when sync stopped because emptiness looks like unexpected data loss. */
  blocked?: boolean;
  at: string;
}

export function readSyncLock(): SyncLock | null {
  try {
    const lock = JSON.parse(readFileSync(syncLockPath(), 'utf8')) as SyncLock;
    return lock?.version === LOCK_VERSION ? lock : null;
  } catch {
    return null;
  }
}

export function readSyncState(): SyncState | null {
  try {
    const state = JSON.parse(readFileSync(syncStatePath(), 'utf8')) as SyncState;
    return state?.version === LOCK_VERSION ? state : null;
  } catch {
    return null;
  }
}

function writeSyncState(state: SyncState, dir = baseDir()): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'sync-state.json'), JSON.stringify(state));
  } catch {
    /* a missing status file must not break the sync */
  }
}

function writeLock(phase: SyncLock['phase'], dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sync.lock'),
    JSON.stringify({
      version: LOCK_VERSION,
      pid: process.pid,
      phase,
      at: new Date().toISOString(),
    }),
  );
}

/**
 * Refuse to run two syncs at once. A lock left by a dead process is removed.
 */
function beginSyncLock(dir: string): void {
  const lockPath = join(dir, 'sync.lock');
  let existing: SyncLock | null = null;
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as SyncLock;
    if (lock?.version === LOCK_VERSION) existing = lock;
  } catch {
    /* no lock */
  }
  if (existing) {
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch {
      /* not running */
    }
    if (alive) throw new Error(`a download sync is already running (pid ${existing.pid})`);
    rmSync(lockPath, { force: true });
  }
  writeLock('checking', dir);
}

function setSyncPhase(phase: SyncLock['phase'], dir: string): void {
  try {
    writeLock(phase, dir);
  } catch {
    /* the lock is advisory */
  }
}

function endSyncLock(dir: string): void {
  try {
    rmSync(join(dir, 'sync.lock'), { force: true });
  } catch {
    /* already gone */
  }
}

/** Injected lifecycle and IO for fixture tests; production defaults below. */
export interface SyncDeps {
  readChrome: (profile: string) => Promise<DownloadKeys>;
  readPlayer: (profile: string) => Promise<DownloadKeys>;
  chromeRunning: (chromeProfile: string) => boolean;
  stopPlayer: () => Promise<void>;
  startPlayer: () => Promise<{ running: boolean }>;
  readTarget: (() => Promise<DownloadKeys>) | null;
  pushChrome: (
    keys: DownloadKeys,
    opts: { profile: string; limit?: number },
  ) => Promise<{
    tracks: number;
    albums: number;
    failed: number;
  }>;
  chromeProfile: () => string;
  playerProfile: () => string;
  stateDir: () => string;
  /** Filesystem overrides for fault injection in tests. */
  fs: {
    cloneDir: (src: string, dest: string) => boolean;
    rename: (from: string, to: string) => void;
    rm: (path: string) => void;
    exists: (path: string) => boolean;
  };
}

function defaultDeps(): SyncDeps {
  return {
    readChrome: (profile) => readKeys(profile, true),
    readPlayer: readPlayerKeys,
    chromeRunning: chromeProfileInUse,
    stopPlayer: async () => {
      if ((await headlessStatus()).running) {
        const stopped = await stopHeadless();
        if (!stopped) throw new Error('the headless player did not stop before the store swap');
      }
    },
    startPlayer: async () => {
      const status = await startHeadless();
      return { running: Boolean(status.running) };
    },
    readTarget: null,
    pushChrome: (keys, opts) =>
      pushDownloadsToChrome(keys, {
        profile: opts.profile,
        limit: opts.limit,
      }),
    chromeProfile: chromeProfileDir,
    playerProfile: () => join(HEADLESS_PROFILE, 'Default'),
    stateDir: baseDir,
    fs: {
      cloneDir,
      rename: (from, to) => renameSync(from, to),
      rm: (path) => rmSync(path, { recursive: true, force: true }),
      exists: existsSync,
    },
  };
}

function resolveDeps(overrides: Partial<SyncDeps> | undefined): SyncDeps {
  const base = defaultDeps();
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    fs: { ...base.fs, ...overrides.fs },
  };
}

/** Clone a directory where the filesystem supports it, else copy normally. */
function cloneDir(src: string, dest: string): boolean {
  rmSync(dest, { recursive: true, force: true });
  if (process.platform === 'darwin') {
    const res = spawnSync('cp', ['-cR', src, dest], { encoding: 'utf8' });
    if (res.status === 0) return true;
    rmSync(dest, { recursive: true, force: true });
  }
  cpSync(src, dest, { recursive: true });
  return false;
}

// ------------------------------------------------------------ diff

export interface DownloadKeys {
  tracks: string[];
  albums: string[];
}

export interface DownloadDiff {
  chrome: DownloadKeys;
  player: DownloadKeys;
  chromeOnly: DownloadKeys;
  playerOnly: DownloadKeys;
  upToDate: boolean;
}

export function countKeys(keys: DownloadKeys): number {
  return keys.tracks.length + keys.albums.length;
}

export function diffKeys(chrome: DownloadKeys, player: DownloadKeys): DownloadDiff {
  const chromeTracks = new Set(chrome.tracks);
  const chromeAlbums = new Set(chrome.albums);
  const playerTracks = new Set(player.tracks);
  const playerAlbums = new Set(player.albums);
  const chromeOnly: DownloadKeys = {
    tracks: chrome.tracks.filter((id) => !playerTracks.has(id)),
    albums: chrome.albums.filter((id) => !playerAlbums.has(id)),
  };
  const playerOnly: DownloadKeys = {
    tracks: player.tracks.filter((id) => !chromeTracks.has(id)),
    albums: player.albums.filter((id) => !chromeAlbums.has(id)),
  };
  return {
    chrome,
    player,
    chromeOnly,
    playerOnly,
    upToDate: countKeys(chromeOnly) === 0 && countKeys(playerOnly) === 0,
  };
}

export type SyncPlan = 'up-to-date' | 'pull' | 'push-then-pull' | 'pending';

/**
 * Decide what a normal sync should do. A pull replaces the player store, so it
 * is only allowed when the player holds nothing Chrome lacks.
 */
export function planSync(
  diff: DownloadDiff,
  opts: {
    pullOnly?: boolean;
    force?: boolean;
    chromeRunning?: boolean;
    /** False for the TUI's background check: report, do not push. */
    allowPush?: boolean;
  } = {},
): SyncPlan {
  const chromeOnly = countKeys(diff.chromeOnly);
  const playerOnly = countKeys(diff.playerOnly);
  if (opts.force) return chromeOnly ? 'pull' : 'up-to-date';
  if (!chromeOnly && !playerOnly) return 'up-to-date';
  if (opts.pullOnly) return playerOnly ? 'pending' : 'pull';
  if (playerOnly) {
    if (opts.allowPush === false || opts.chromeRunning) return 'pending';
    return 'push-then-pull';
  }
  return 'pull';
}

/** Narrow a player-only set to one `targetKey` from the TUI's download action. */
export function filterDownloadKeys(keys: DownloadKeys, only?: string): DownloadKeys {
  if (!only) return keys;
  const at = only.indexOf(':');
  const kind = at < 0 ? '' : only.slice(0, at);
  const id = at < 0 ? only : only.slice(at + 1);
  if (!id) return keys;
  if (kind === 'song' || kind === 'track') {
    return { tracks: keys.tracks.filter((item) => item === id), albums: [] };
  }
  if (kind === 'album' || kind === 'playlist') {
    return { tracks: [], albums: keys.albums.filter((item) => item === id) };
  }
  return keys;
}

async function readKeys(profile: string, allowMissing = false): Promise<DownloadKeys> {
  try {
    const found = await readChromeOffline(profile);
    return {
      tracks: parseMediaKeys(found.mediaKeys ?? []),
      albums: parseEntityKeys(found.entityKeys ?? []),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/no downloads database/i.test(message)) {
      if (allowMissing) return { tracks: [], albums: [] };
      throw new Error(`downloads storage unavailable: ${message}`);
    }
    throw e;
  }
}

function ids(items: Array<{ id: string | null }>): string[] {
  return items.map((item) => item.id).filter((id): id is string => Boolean(id));
}

/**
 * Read the player's store through the live page when possible. Copying a
 * running LevelDB can miss unflushed writes, which would look like the player
 * is missing a track and allow a pull that overwrites it.
 */
async function readPlayerKeys(playerProfile: string): Promise<DownloadKeys> {
  try {
    const status = await headlessStatus();
    // A stopped player has flushed its store, so the copy is safe and does not
    // start a browser just to inspect counts.
    if (!status.running) return await readKeys(playerProfile, true);
    if (!status.signedIn) await startHeadless();
    const client = new Client();
    try {
      const report = await listOffline(client, {
        source: 'player',
        names: false,
        albums: true,
        tracks: true,
      });
      return { tracks: ids(report.tracks), albums: ids(report.albums) };
    } finally {
      await client.close();
    }
  } catch (e) {
    // Never substitute a copy of a *running* store: it can miss unflushed
    // writes and make the diff believe the player lost a track.
    const status = await headlessStatus().catch(() => ({ running: false }));
    if (!status.running) return await readKeys(playerProfile, true);
    throw e;
  }
}

async function readObservations(
  chromeProfile: string,
  playerProfile: string,
  deps: SyncDeps,
): Promise<{ chrome: InventoryObservation; player: InventoryObservation }> {
  const observe = async (
    source: InventorySource,
    profile: string,
    loader: () => Promise<DownloadKeys>,
  ): Promise<InventoryObservation> => {
    try {
      return observeKeys(source, profile, await loader());
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return unavailableObservation(source, profile, message);
    }
  };
  const [chrome, player] = await Promise.all([
    observe('chrome-profile', chromeProfile, () => deps.readChrome(chromeProfile)),
    observe('player', playerProfile, () => deps.readPlayer(playerProfile)),
  ]);
  return { chrome, player };
}

function keysOfObservation(observation: InventoryObservation): DownloadKeys {
  if (observation.state === 'unavailable') return { tracks: [], albums: [] };
  return { tracks: observation.tracks ?? [], albums: observation.albums ?? [] };
}

function writeInventoryResult(inventory: ReturnType<typeof readInventory>, dir: string) {
  if (inventory) writeInventory(inventory, dir);
  return inventory;
}

function inventoryReport(assessment: InventoryAssessment): NonNullable<SyncResult['inventory']> {
  return {
    status: assessment.status,
    suspicious: assessment.suspicious,
    bothProfilesEmpty: assessment.bothProfilesEmpty,
    summary: assessment.summary,
    warnings: assessment.warnings,
    guidance: assessment.guidance,
    inventoryPath: assessment.inventoryPath,
  };
}

export interface DownloadInspection {
  diff: DownloadDiff;
  chromeRunning: boolean;
  observations: InventoryObservation[];
  inventory: InventoryAssessment;
}

export async function diffDownloads(
  opts: {
    chromeProfile?: string;
    playerProfile?: string;
    deps?: Partial<SyncDeps>;
  } = {},
): Promise<DownloadDiff> {
  const chromeProfile = opts.chromeProfile ?? chromeProfileDir();
  const playerProfile = opts.playerProfile ?? join(HEADLESS_PROFILE, 'Default');
  const deps = resolveDeps(opts.deps);
  const [chrome, player] = await Promise.all([
    readKeys(chromeProfile),
    deps.readPlayer(playerProfile),
  ]);
  return diffKeys(chrome, player);
}

/**
 * Read both stores without throwing on a failed read, persist non-empty
 * verified observations to the durable inventory, and diagnose loss.
 */
export async function inspectDownloads(
  opts: {
    chromeProfile?: string;
    playerProfile?: string;
    stateDir?: string;
    deps?: Partial<SyncDeps>;
  } = {},
): Promise<DownloadInspection> {
  const deps = resolveDeps(opts.deps);
  const dir = opts.stateDir ?? deps.stateDir();
  const chromeProfile = opts.chromeProfile ?? deps.chromeProfile();
  const playerProfile = opts.playerProfile ?? deps.playerProfile();
  const { chrome, player } = await readObservations(chromeProfile, playerProfile, deps);
  const observations = [chrome, player];
  const existing = readInventory(dir);
  const at = new Date().toISOString();
  const persisted = persistObservations(observations, existing, at, dir);
  const assessment = assessInventory(observations, existing ?? persisted, dir, { playerProfile });
  const diff = diffKeys(keysOfObservation(chrome), keysOfObservation(player));
  return {
    diff,
    chromeRunning: deps.chromeRunning(chromeProfile),
    observations,
    inventory: assessment,
  };
}

/** Is the Chrome profile that owns these downloads running? */
export function chromeProfileInUse(profile = chromeProfileDir()): boolean {
  return chromeDirInUse(chromeUserDataDir(profile));
}

// ------------------------------------------------------------ push

export interface PushResult {
  tracks: number;
  albums: number;
  failed: number;
  errors: Array<{ id: string; action: string }>;
}

/**
 * Push downloads that exist only in the player into Chrome by driving the
 * official app on the real Chrome profile. Chrome must be quit: it holds the
 * profile lock and would overwrite a store changed underneath it.
 */
export async function pushDownloadsToChrome(
  keys: DownloadKeys,
  opts: {
    profile?: string;
    limit?: number;
    onProgress?: (done: number, total: number, item: string) => void;
  } = {},
): Promise<PushResult> {
  const tasks = [
    ...[...new Set(keys.tracks)].map((id) => ({ kind: 'track' as const, id })),
    ...[...new Set(keys.albums)].map((id) => ({ kind: 'album' as const, id })),
  ];
  const limit = opts.limit && opts.limit > 0 ? opts.limit : tasks.length;
  const batch = tasks.slice(0, Math.max(0, limit));
  const result: PushResult = { tracks: 0, albums: 0, failed: 0, errors: [] };
  if (!batch.length) return result;

  const profile = opts.profile ?? chromeProfileDir();
  const userData = chromeUserDataDir(profile);
  if (!existsSync(join(userData, 'Local State'))) {
    throw new Error(
      `no Chrome profile at ${userData} (set YTM_CHROME_PROFILE if Chrome uses another one)`,
    );
  }
  if (chromeDirInUse(userData)) {
    throw new Error(`Chrome is running with ${userData} — quit Chrome before pushing downloads`);
  }

  const session = await openProfileSession(userData, {
    profileDirectory: userData === profile ? undefined : basename(profile),
  });
  try {
    if (!session.signedIn) {
      throw new Error('the Chrome profile is not signed in to YouTube Music');
    }
    const client = new Client(session.tab);
    for (let i = 0; i < batch.length; i++) {
      const task = batch[i];
      opts.onProgress?.(i, batch.length, task.id);
      try {
        const progress = (state: string) =>
          opts.onProgress?.(i, batch.length, `${task.id} ${state}`);
        // Songs must be downloaded by exact video id: the app's search can
        // return a different release. Albums/playlists are identified by id.
        const song =
          task.kind === 'track' ? await songById(task.id).catch(() => undefined) : undefined;
        const res =
          task.kind === 'track'
            ? await downloadSongExact(
                client,
                {
                  kind: 'song',
                  videoId: task.id,
                  title: song?.title,
                  artist: song?.artist,
                },
                { onProgress: progress },
              )
            : await downloadTarget(
                client,
                { kind: 'album', playlistId: task.id },
                { onProgress: progress },
              );
        if (res.ok) {
          if (task.kind === 'track') result.tracks++;
          else result.albums++;
        } else {
          result.failed++;
          result.errors.push({ id: task.id, action: res.action });
        }
      } catch (e) {
        result.failed++;
        result.errors.push({
          id: task.id,
          action: e instanceof Error ? e.message : String(e),
        });
      }
    }
  } finally {
    await session.close();
  }
  return result;
}

// ------------------------------------------------------------ sync

export interface SyncResult {
  upToDate: boolean;
  chromeProfile: string;
  playerProfile: string;
  albums: number;
  tracks: number;
  /** True when the media store was cloned instead of byte-copied. */
  cloned: boolean;
  pulled?: boolean;
  playerOnly?: number;
  chromeOnly?: number;
  pending?: number;
  pushed?: { tracks: number; albums: number };
  failed?: number;
  chromeRunning?: boolean;
  forced?: boolean;
  /** Non-destructive diagnosis when the inventory dropped or could not be read. */
  inventory?: NonNullable<SyncState['inventory']>;
  /** True when sync refused to act because of suspicious (possibly lost) data. */
  blocked?: boolean;
  /** Backup folders that could not be cleaned after a verified sync. */
  backupPaths?: string[];
  /** Number of IDs confirmed by the post-restart authoritative read. */
  validatedCounts?: number;
}

export interface SyncOptions {
  check?: boolean;
  /** Only push player downloads into Chrome; do not import. */
  toChrome?: boolean;
  /** Only import; leave player-only downloads in place. */
  pullOnly?: boolean;
  /** Allow an import that drops player-only downloads. */
  force?: boolean;
  /** Push only one target key, such as `song:<videoId>` or `album:<id>`. */
  only?: string;
  /** Cap how many items a push processes. */
  limit?: number;
  onPushProgress?: (done: number, total: number, item: string) => void;
  /** Fixture/test injection; production uses the real filesystem and browser. */
  deps?: Partial<SyncDeps>;
  /** Directory holding sync.lock, sync-state.json and the inventory. */
  stateDir?: string;
}

interface SwapPair {
  src: string;
  target: string;
  staged: string;
  previous: string;
  existed: boolean;
  swappedOut: boolean;
  swappedIn: boolean;
}

export interface SwapOptions {
  pairs: Array<{ src: string; target: string }>;
  nonce: string;
  fs: Pick<SyncDeps['fs'], 'cloneDir' | 'rename' | 'rm' | 'exists'>;
  /** Validate after the new store is in place and the player restarted. */
  verify: () => Promise<void>;
  /** Best-effort stop of the restarted player after a rollback (ignore errors). */
  afterRollback?: () => Promise<void>;
}

/**
 * Stage both stores completely before touching any original, then swap them in
 * and keep the originals as backups until `verify` proves the target is good.
 * Only changes made by this attempt are undone; a backup that cannot be
 * restored stays on disk with instructions instead of being deleted.
 */
export async function replacePlayerStores(opts: SwapOptions): Promise<{
  cloned: boolean;
  backups: string[];
}> {
  const { fs } = opts;
  const pairs: SwapPair[] = opts.pairs.map((pair) => ({
    ...pair,
    staged: `${pair.target}.sync-stage-${opts.nonce}`,
    previous: `${pair.target}.pre-sync-${opts.nonce}`,
    existed: false,
    swappedOut: false,
    swappedIn: false,
  }));

  const cleanupStaged = () => {
    for (const pair of pairs) {
      try {
        fs.rm(pair.staged);
      } catch {
        /* a leftover staging dir is safer than deleting an original */
      }
    }
  };

  let cloned = true;
  try {
    // Stage everything first. A copy failure leaves every original untouched.
    for (const pair of pairs) cloned = fs.cloneDir(pair.src, pair.staged) && cloned;
  } catch (e) {
    cleanupStaged();
    throw e;
  }

  try {
    for (const pair of pairs) {
      pair.existed = fs.exists(pair.target);
      if (pair.existed) {
        fs.rename(pair.target, pair.previous);
        pair.swappedOut = true;
      }
      fs.rename(pair.staged, pair.target);
      pair.swappedIn = true;
    }
  } catch (e) {
    const unrestored: string[] = [];
    // Undo every change this attempt actually made, newest pair first.
    for (const pair of [...pairs].reverse()) {
      try {
        if (pair.swappedIn) fs.rm(pair.target);
        if (pair.swappedOut) {
          if (fs.exists(pair.previous)) {
            fs.rename(pair.previous, pair.target);
            pair.swappedOut = false;
          }
        }
      } catch {
        if (pair.swappedOut && fs.exists(pair.previous)) unrestored.push(pair.previous);
      }
      try {
        if (!pair.swappedIn) fs.rm(pair.staged);
      } catch {
        /* leave a staging dir rather than touch an original */
      }
    }
    if (unrestored.length) {
      const message = e instanceof Error ? e.message : String(e);
      const backups = [...new Set(unrestored)];
      const error = new Error(
        `${message} (rollback incomplete; recoverable backups kept at: ${backups.join(', ')})`,
      ) as Error & { backups?: string[] };
      error.backups = backups;
      throw error;
    }
    throw e;
  }

  try {
    await opts.verify();
  } catch (e) {
    try {
      await opts.afterRollback?.();
    } catch (stopError) {
      const kept = pairs
        .filter((pair) => pair.swappedOut && fs.exists(pair.previous))
        .map((pair) => pair.previous);
      const base = e instanceof Error ? e.message : String(e);
      const why = stopError instanceof Error ? stopError.message : String(stopError);
      const detail = kept.length ? `; recoverable backups kept at: ${kept.join(', ')}` : '';
      throw new Error(
        `${base} (could not stop the restarted player for rollback: ${why}${detail})`,
      );
    }
    const unrestored: string[] = [];
    for (const pair of [...pairs].reverse()) {
      try {
        if (pair.swappedIn) {
          if (fs.exists(pair.target)) fs.rm(pair.target);
          pair.swappedIn = false;
        }
        if (pair.swappedOut && fs.exists(pair.previous)) {
          fs.rename(pair.previous, pair.target);
          pair.swappedOut = false;
        }
      } catch {
        // Only report a recoverable backup when this attempt actually created one.
        if (pair.swappedOut && fs.exists(pair.previous)) unrestored.push(pair.previous);
      }
    }
    if (unrestored.length) {
      const message = e instanceof Error ? e.message : String(e);
      const backups = [...new Set(unrestored)];
      const error = new Error(
        `${message} (validation failed and rollback incomplete; recoverable backups kept at: ${backups.join(
          ', ',
        )})`,
      ) as Error & { backups?: string[] };
      error.backups = backups;
      throw error;
    }
    throw e;
  }

  // Verified: only now remove the pre-sync backups.
  const backups: string[] = [];
  for (const pair of pairs) {
    if (pair.swappedOut) {
      try {
        fs.rm(pair.previous);
      } catch {
        backups.push(pair.previous);
      }
    }
  }
  return { cloned, backups };
}

/**
 * Keep the player and Chrome stores in step. A pull is only performed when the
 * player would not lose downloads; otherwise the player-only items are pushed
 * to Chrome first (when Chrome is closed) or reported as pending.
 */

export async function syncChromeDownloads(opts: SyncOptions = {}): Promise<SyncResult> {
  const startedAt = new Date().toISOString();
  const deps = resolveDeps(opts.deps);
  const stateRoot = opts.stateDir ?? deps.stateDir();
  const chromeProfile = deps.chromeProfile();
  const playerProfile = deps.playerProfile();
  let locked = false;

  try {
    beginSyncLock(stateRoot);
    locked = true;

    const readAll = async (): Promise<DownloadInspection> =>
      inspectDownloads({ chromeProfile, playerProfile, stateDir: stateRoot, deps });

    let inspection = await readAll();
    const chromeRunning = inspection.chromeRunning;
    let diff = inspection.diff;
    let pushed: { tracks: number; albums: number } | undefined;
    let failed = 0;

    const diagnosis = () =>
      inspection.inventory.status !== 'ok' ? inventoryReport(inspection.inventory) : undefined;

    const finishWithoutPull = (fields: Partial<SyncResult> & { upToDate: boolean }) => {
      const report = diagnosis();
      const state: SyncState = {
        version: LOCK_VERSION,
        ok: true,
        upToDate: fields.upToDate,
        playerOnly: fields.playerOnly,
        chromeOnly: fields.chromeOnly,
        pending: fields.pending,
        albums: fields.albums,
        tracks: fields.tracks,
        pulled: fields.pulled,
        pushedTracks: pushed?.tracks ?? 0,
        pushedAlbums: pushed?.albums ?? 0,
        failed,
        chromeRunning,
        forced: opts.force,
        blocked: fields.blocked,
        inventory: report,
        at: startedAt,
      };
      writeSyncState(state, stateRoot);
      return {
        chromeProfile,
        playerProfile,
        albums: 0,
        tracks: 0,
        cloned: false,
        ...fields,
        inventory: report,
      } satisfies SyncResult;
    };

    const shouldBlock = (current: DownloadInspection): boolean => {
      if (!current.inventory.suspicious || opts.force) return false;
      const chromeObs = current.observations.find((o) => o.source === 'chrome-profile');
      const playerObs = current.observations.find((o) => o.source === 'player');
      const chromeOk = chromeObs?.state === 'ok';
      const playerOk = playerObs?.state === 'ok';
      const chromeWarning = current.inventory.warnings.find((w) => w.source === 'chrome-profile');
      const playerWarning = current.inventory.warnings.find((w) => w.source === 'player');

      if (opts.toChrome) {
        // Pushing writes only Chrome. It is safe only from a verified,
        // non-empty player source; a suspicious Chrome target is what we are
        // about to restore, so do not block on the destination's history.
        return playerWarning !== undefined || !playerOk;
      }

      // A pull needs a trustworthy non-empty Chrome source. If Chrome cannot
      // be read, or both sides are empty/unreliable, never overwrite.
      const chromeKeys = keysOfObservation(
        chromeObs ?? { state: 'unavailable', source: 'chrome-profile', profile: '' },
      );
      if (!chromeOk || countKeys(chromeKeys) === 0) return true;
      // A one-sided empty player with an intact Chrome store is the normal
      // recoverable loss: let the normal pull restore it, unless Chrome
      // itself also lost verified items.
      if (playerWarning?.kind === 'unexpected-zero' && chromeWarning === undefined) return false;
      // A read-error on the player is not proof the store lacks data, so that
      // still needs --force. Any remaining suspicious state blocks too.
      if (!playerOk) return true;
      return true;
    };

    const push = async (keys: DownloadKeys) => {
      setSyncPhase('syncing', stateRoot);
      const res = await deps.pushChrome(keys, {
        profile: chromeProfile,
        limit: opts.limit,
      });
      pushed = { tracks: res.tracks, albums: res.albums };
      failed = res.failed;
    };

    if (opts.toChrome) {
      const wanted = filterDownloadKeys(diff.playerOnly, opts.only);
      const pending = countKeys(wanted);
      if (pending && !chromeRunning) {
        await push(wanted);
        inspection = await inspectDownloads({
          chromeProfile,
          playerProfile,
          stateDir: stateRoot,
          deps: { ...opts.deps, readPlayer: async () => diff.player },
        });
        diff = inspection.diff;
      }
      const stillPending = countKeys(diff.playerOnly);
      const chromeOnly = countKeys(diff.chromeOnly);
      const upToDate = !stillPending && !chromeOnly;
      return finishWithoutPull({
        upToDate,
        playerOnly: stillPending,
        chromeOnly,
        pending: stillPending,
        pushed,
        chromeRunning,
      });
    }

    if (shouldBlock(inspection)) {
      // Unexpected zero or an unavailable read: never propagate emptiness
      // destructively. Report the loss and what to check instead.
      const pending = countKeys(diff.playerOnly);
      const chromeOnly = countKeys(diff.chromeOnly);
      return finishWithoutPull({
        upToDate: false,
        blocked: true,
        playerOnly: pending,
        chromeOnly,
        pending,
        chromeRunning,
        forced: opts.force,
      });
    }

    if (inspection.inventory.suspicious && !shouldBlock(inspection) && !opts.force) {
      // Reflect the one-sided loss the user is about to recover.
      const chromeOnly = countKeys(diff.chromeOnly);
      if (chromeOnly === 0) {
        const pending = countKeys(diff.playerOnly);
        return finishWithoutPull({
          upToDate: false,
          playerOnly: pending,
          chromeOnly: 0,
          pending,
          chromeRunning,
        });
      }
    }

    const plan = planSync(diff, {
      pullOnly: opts.pullOnly,
      force: opts.force,
      chromeRunning,
      allowPush: !opts.check,
    });

    if (plan === 'up-to-date' || plan === 'pending') {
      const pending = countKeys(diff.playerOnly);
      const chromeOnly = countKeys(diff.chromeOnly);
      if (opts.force && plan === 'up-to-date') {
        const now = new Date().toISOString();
        let inv = readInventory(stateRoot);
        inv = resetInventoryEntry(
          inv,
          'player',
          playerProfile,
          { tracks: diff.player.tracks, albums: diff.player.albums },
          now,
          { allowEmpty: true },
        );
        inv = resetInventoryEntry(
          inv,
          'chrome-profile',
          chromeProfile,
          { tracks: diff.chrome.tracks, albums: diff.chrome.albums },
          now,
          { allowEmpty: true },
        );
        writeInventoryResult(inv, stateRoot);
        const observation = [
          observeKeys('player', playerProfile, diff.player),
          observeKeys('chrome-profile', chromeProfile, diff.chrome),
        ];
        inspection = {
          ...inspection,
          observations: observation,
          inventory: assessInventory(observation, inv, stateRoot, { playerProfile }),
        };
      }
      return finishWithoutPull({
        upToDate: plan === 'up-to-date' && pending === 0,
        playerOnly: pending,
        chromeOnly,
        pending,
        chromeRunning,
        forced: opts.force,
      });
    }

    if (plan === 'push-then-pull') {
      const playerBeforePush = diff.player;
      await push(diff.playerOnly);
      inspection = await inspectDownloads({
        chromeProfile,
        playerProfile,
        stateDir: stateRoot,
        deps: { ...opts.deps, readPlayer: async () => playerBeforePush },
      });
      diff = inspection.diff;
      const pending = countKeys(diff.playerOnly);
      if (pending && !opts.force) {
        const chromeOnly = countKeys(diff.chromeOnly);
        return finishWithoutPull({
          upToDate: false,
          playerOnly: pending,
          chromeOnly,
          pending,
          pushed,
          chromeRunning,
        });
      }
      if (shouldBlock(inspection)) {
        const chromeOnly = countKeys(diff.chromeOnly);
        return finishWithoutPull({
          upToDate: false,
          blocked: true,
          playerOnly: pending,
          chromeOnly,
          pending,
          pushed,
          chromeRunning,
          forced: opts.force,
        });
      }
    }

    const chromeOnly = countKeys(diff.chromeOnly);
    if (chromeOnly === 0 && !opts.force) {
      // Nothing to import; the player may still hold items Chrome lacks.
      const pending = countKeys(diff.playerOnly);
      return finishWithoutPull({
        upToDate: pending === 0,
        playerOnly: pending,
        chromeOnly: 0,
        pending,
        pushed,
        chromeRunning,
      });
    }

    // From here on the player is stopped and replaced with Chrome's store.
    // Capture the exact expected IDs before any mutation; counts or titles
    // are not proof the target holds what we meant to write.
    const chromeObservation =
      inspection.observations.find((o) => o.source === 'chrome-profile') ??
      inspection.observations[0];
    const expected = keysOfObservation(chromeObservation);
    const expectedTracks = new Set(expected.tracks);
    const expectedAlbums = new Set(expected.albums);
    if (!expectedTracks.size && !expectedAlbums.size) {
      throw new Error(
        'Chrome reports no download IDs to import; refusing to replace the player store',
      );
    }

    setSyncPhase('syncing', stateRoot);
    const player = originDirs(playerProfile);
    const chrome = originDirs(chromeProfile);
    mkdirSync(dirname(player.leveldb), { recursive: true });
    await deps.stopPlayer();

    if (!deps.fs.exists(chrome.leveldb) || !deps.fs.exists(chrome.blob)) {
      throw new Error(
        `no YouTube Music downloads storage in ${chromeProfile} (looked for ${ORIGIN}.leveldb/.blob)`,
      );
    }

    let verifiedCounts = { albums: 0, tracks: 0 };
    const { cloned, backups } = await replacePlayerStores({
      pairs: [
        { src: chrome.leveldb, target: player.leveldb },
        { src: chrome.blob, target: player.blob },
      ],
      nonce: `${process.pid}-${Date.now()}`,
      fs: deps.fs,
      afterRollback: async () => {
        await deps.stopPlayer();
      },
      verify: async () => {
        const status = await deps.startPlayer();
        if (!status.running) throw new Error('the headless player did not start after the sync');
        let actual: DownloadKeys;
        if (deps.readTarget) {
          actual = await deps.readTarget();
        } else {
          const client = new Client();
          try {
            const report = await listOffline(client, {
              source: 'player',
              names: false,
              albums: true,
              tracks: true,
            });
            actual = { tracks: ids(report.tracks), albums: ids(report.albums) };
          } finally {
            await client.close();
          }
        }
        verifiedCounts = { albums: actual.albums.length, tracks: actual.tracks.length };
        const actualTracks = new Set(actual.tracks);
        const actualAlbums = new Set(actual.albums);
        const missing = [
          ...[...expectedTracks].filter((id) => !actualTracks.has(id)).map((id) => `track:${id}`),
          ...[...expectedAlbums].filter((id) => !actualAlbums.has(id)).map((id) => `album:${id}`),
        ];
        if (missing.length) {
          const show = missing.slice(0, 5).join(', ');
          throw new Error(
            `the player store does not contain the expected downloads after sync (missing ${missing.length}: ${show}${missing.length > 5 ? ', …' : ''})`,
          );
        }
      },
    });

    // Promote the post-restart verified target IDs into the durable inventory.
    const verified = verifiedCounts.tracks + verifiedCounts.albums;
    const dir = stateRoot;
    const now = new Date().toISOString();
    const expectedKeys = { tracks: [...expectedTracks], albums: [...expectedAlbums] };
    let updatedInventory = persistObservations(
      [
        {
          source: 'player',
          profile: playerProfile,
          state: 'ok',
          tracks: [...expectedTracks],
          albums: [...expectedAlbums],
        },
      ],
      readInventory(dir),
      now,
      dir,
    );
    if (opts.force) {
      // The user confirmed a forced replacement: treat the verified store as
      // the new baseline on both sides so history does not re-block syncs.
      if (updatedInventory) {
        updatedInventory = resetInventoryEntry(
          updatedInventory,
          'player',
          playerProfile,
          expectedKeys,
          now,
        );
      }
      const chromeObs = inspection.observations.find((o) => o.source === 'chrome-profile');
      if (updatedInventory && chromeObs?.state === 'ok') {
        updatedInventory = resetInventoryEntry(
          updatedInventory,
          'chrome-profile',
          chromeProfile,
          { tracks: chromeObs.tracks ?? [], albums: chromeObs.albums ?? [] },
          now,
        );
      }
      updatedInventory = writeInventoryResult(updatedInventory, dir);
    }
    const freshObservation = observeKeys('player', playerProfile, {
      tracks: [...expectedTracks],
      albums: [...expectedAlbums],
    });
    const freshObservations = inspection.observations.map((o) =>
      o.source === 'player' ? freshObservation : o,
    );
    inspection = {
      ...inspection,
      observations: freshObservations,
      inventory: assessInventory(freshObservations, updatedInventory, dir, { playerProfile }),
    };
    return finishWithoutPull({
      upToDate: false,
      pulled: true,
      albums: verifiedCounts.albums,
      tracks: verifiedCounts.tracks,
      playerOnly: 0,
      chromeOnly: 0,
      pending: 0,
      pushed,
      chromeRunning,
      forced: opts.force,
      cloned,
      backupPaths: backups.length ? backups : undefined,
      validatedCounts: verified,
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    writeSyncState({ version: LOCK_VERSION, ok: false, error, at: startedAt }, stateRoot);
    throw e;
  } finally {
    if (locked) endSyncLock(stateRoot);
  }
}
