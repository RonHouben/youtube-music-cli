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
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
import {
  listOffline,
  parseEntityKeys,
  parseMediaKeys,
  readChromeOffline,
} from './offline.js';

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
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'ytm')
    : join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ytm');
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

function writeSyncState(state: SyncState): void {
  try {
    mkdirSync(baseDir(), { recursive: true });
    writeFileSync(syncStatePath(), JSON.stringify(state));
  } catch {
    /* a missing status file must not break the sync */
  }
}

function writeLock(phase: SyncLock['phase']): void {
  mkdirSync(baseDir(), { recursive: true });
  writeFileSync(
    syncLockPath(),
    JSON.stringify({ version: LOCK_VERSION, pid: process.pid, phase, at: new Date().toISOString() }),
  );
}

/**
 * Refuse to run two syncs at once. A lock left by a dead process is removed.
 */
function beginSyncLock(): void {
  const existing = readSyncLock();
  if (existing) {
    let alive = false;
    try {
      process.kill(existing.pid, 0);
      alive = true;
    } catch {
      /* not running */
    }
    if (alive) throw new Error(`a download sync is already running (pid ${existing.pid})`);
    rmSync(syncLockPath(), { force: true });
  }
  writeLock('checking');
}

function setSyncPhase(phase: SyncLock['phase']): void {
  try {
    writeLock(phase);
  } catch {
    /* the lock is advisory */
  }
}

function endSyncLock(): void {
  try {
    rmSync(syncLockPath(), { force: true });
  } catch {
    /* already gone */
  }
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

async function readKeys(profile: string): Promise<DownloadKeys> {
  try {
    const found = await readChromeOffline(profile);
    return {
      tracks: parseMediaKeys(found.mediaKeys ?? []),
      albums: parseEntityKeys(found.entityKeys ?? []),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (/no downloads database/i.test(message)) return { tracks: [], albums: [] };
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
    if (!status.running) return await readKeys(playerProfile);
    if (!status.signedIn) await startHeadless();
    const client = new Client('headless');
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
    if (!status.running) return await readKeys(playerProfile);
    throw e;
  }
}

export async function diffDownloads(
  opts: { chromeProfile?: string; playerProfile?: string } = {},
): Promise<DownloadDiff> {
  const chromeProfile = opts.chromeProfile ?? chromeProfileDir();
  const playerProfile = opts.playerProfile ?? join(HEADLESS_PROFILE, 'Default');
  const [chrome, player] = await Promise.all([
    readKeys(chromeProfile),
    readPlayerKeys(playerProfile),
  ]);
  return diffKeys(chrome, player);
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
    const client = new Client('headless', session.tab);
    for (let i = 0; i < batch.length; i++) {
      const task = batch[i];
      opts.onProgress?.(i, batch.length, task.id);
      try {
        const progress = (state: string) =>
          opts.onProgress?.(i, batch.length, `${task.id} ${state}`);
        // Songs must be downloaded by exact video id: the app's search can
        // return a different release. Albums/playlists are identified by id.
        const song = task.kind === 'track' ? await songById(task.id).catch(() => undefined) : undefined;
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
}

/**
 * Keep the player and Chrome stores in step. A pull is only performed when the
 * player would not lose downloads; otherwise the player-only items are pushed
 * to Chrome first (when Chrome is closed) or reported as pending.
 */
export async function syncChromeDownloads(opts: SyncOptions = {}): Promise<SyncResult> {
  const startedAt = new Date().toISOString();
  let locked = false;

  try {
    beginSyncLock();
    locked = true;

    const chromeProfile = chromeProfileDir();
    const playerProfile = join(HEADLESS_PROFILE, 'Default');
    const chromeRunning = chromeProfileInUse(chromeProfile);

    let diff = await diffDownloads({ chromeProfile, playerProfile });
    let pushed: { tracks: number; albums: number } | undefined;
    let failed = 0;

    const push = async (keys: DownloadKeys) => {
      setSyncPhase('syncing');
      const res = await pushDownloadsToChrome(keys, {
        profile: chromeProfile,
        limit: opts.limit,
        onProgress: opts.onPushProgress,
      });
      pushed = { tracks: res.tracks, albums: res.albums };
      failed = res.failed;
    };

    if (opts.toChrome) {
      const wanted = filterDownloadKeys(diff.playerOnly, opts.only);
      const pending = countKeys(wanted);
      if (pending && !chromeRunning) {
        await push(wanted);
        diff = await diffDownloads({ chromeProfile, playerProfile });
      }
      const stillPending = countKeys(diff.playerOnly);
      const chromeOnly = countKeys(diff.chromeOnly);
      const upToDate = !stillPending && !chromeOnly;
      writeSyncState({
        version: LOCK_VERSION,
        ok: true,
        upToDate,
        playerOnly: stillPending,
        chromeOnly,
        pending: stillPending,
        chromeRunning,
        pushedTracks: pushed?.tracks ?? 0,
        pushedAlbums: pushed?.albums ?? 0,
        failed,
        at: startedAt,
      });
      return {
        upToDate,
        chromeProfile,
        playerProfile,
        albums: 0,
        tracks: 0,
        cloned: false,
        playerOnly: stillPending,
        chromeOnly,
        pending: stillPending,
        pushed,
        failed,
        chromeRunning,
      };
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
      writeSyncState({
        version: LOCK_VERSION,
        ok: true,
        upToDate: plan === 'up-to-date' && pending === 0,
        playerOnly: pending,
        chromeOnly,
        pending,
        chromeRunning,
        forced: opts.force,
        at: startedAt,
      });
      return {
        upToDate: plan === 'up-to-date' && pending === 0,
        chromeProfile,
        playerProfile,
        albums: 0,
        tracks: 0,
        cloned: false,
        playerOnly: pending,
        chromeOnly,
        pending,
        chromeRunning,
        forced: opts.force,
      };
    }

    if (plan === 'push-then-pull') {
      await push(diff.playerOnly);
      diff = await diffDownloads({ chromeProfile, playerProfile });
      const pending = countKeys(diff.playerOnly);
      if (pending && !opts.force) {
        const chromeOnly = countKeys(diff.chromeOnly);
        writeSyncState({
          version: LOCK_VERSION,
          ok: true,
          upToDate: false,
          playerOnly: pending,
          chromeOnly,
          pending,
          chromeRunning,
          pushedTracks: pushed?.tracks ?? 0,
          pushedAlbums: pushed?.albums ?? 0,
          failed,
          at: startedAt,
        });
        return {
          upToDate: false,
          chromeProfile,
          playerProfile,
          albums: 0,
          tracks: 0,
          cloned: false,
          playerOnly: pending,
          chromeOnly,
          pending,
          pushed,
          failed,
          chromeRunning,
        };
      }
    }

    const chromeOnly = countKeys(diff.chromeOnly);
    if (chromeOnly === 0 && !opts.force) {
      // Nothing to import; the player may still hold items Chrome lacks.
      const pending = countKeys(diff.playerOnly);
      writeSyncState({
        version: LOCK_VERSION,
        ok: true,
        upToDate: pending === 0,
        playerOnly: pending,
        chromeOnly: 0,
        pending,
        chromeRunning,
        pushedTracks: pushed?.tracks ?? 0,
        pushedAlbums: pushed?.albums ?? 0,
        failed,
        at: startedAt,
      });
      return {
        upToDate: pending === 0,
        chromeProfile,
        playerProfile,
        albums: 0,
        tracks: 0,
        cloned: false,
        playerOnly: pending,
        chromeOnly: 0,
        pending,
        pushed,
        failed,
        chromeRunning,
      };
    }

    // From here on the player is stopped and replaced with Chrome's store.
    setSyncPhase('syncing');
    const player = originDirs(playerProfile);
    const chrome = originDirs(chromeProfile);
    mkdirSync(dirname(player.leveldb), { recursive: true });
    if ((await headlessStatus()).running) await stopHeadless();

    if (!existsSync(chrome.leveldb) || !existsSync(chrome.blob)) {
      throw new Error(
        `no YouTube Music downloads storage in ${chromeProfile} (looked for ${ORIGIN}.leveldb/.blob)`,
      );
    }

    const pairs = [
      { src: chrome.leveldb, target: player.leveldb },
      { src: chrome.blob, target: player.blob },
    ].map((p) => ({
      ...p,
      staged: `${p.target}.sync-${process.pid}`,
      previous: `${p.target}.pre-sync`,
    }));

    let cloned = true;
    try {
      // Clone both stores aside first; the player keeps running on its old data
      // until the whole snapshot is ready.
      for (const p of pairs) cloned = cloneDir(p.src, p.staged) && cloned;

      for (const p of pairs) {
        rmSync(p.previous, { recursive: true, force: true });
        if (existsSync(p.target)) renameSync(p.target, p.previous);
      }
      for (const p of pairs) renameSync(p.staged, p.target);
      for (const p of pairs) rmSync(p.previous, { recursive: true, force: true });
    } catch (e) {
      // Put back whatever was moved aside; never leave a half-swapped store.
      for (const p of [...pairs].reverse()) {
        rmSync(p.staged, { recursive: true, force: true });
        rmSync(p.target, { recursive: true, force: true });
        if (existsSync(p.previous)) renameSync(p.previous, p.target);
      }
      throw e;
    }

    const status = await startHeadless();
    if (!status.running) throw new Error('the headless player did not start after the sync');

    const client = new Client('headless');
    try {
      const report = await listOffline(client, {
        source: 'player',
        names: false,
        albums: true,
        tracks: true,
      });
      if (!report.counts.albums && !report.counts.tracks) {
        throw new Error('the sync produced no downloads in the player store');
      }
      writeSyncState({
        version: LOCK_VERSION,
        ok: true,
        upToDate: false,
        albums: report.counts.albums,
        tracks: report.counts.tracks,
        pulled: true,
        playerOnly: 0,
        chromeOnly: 0,
        pending: 0,
        pushedTracks: pushed?.tracks ?? 0,
        pushedAlbums: pushed?.albums ?? 0,
        failed,
        forced: opts.force,
        at: startedAt,
      });
      return {
        upToDate: false,
        chromeProfile,
        playerProfile,
        albums: report.counts.albums,
        tracks: report.counts.tracks,
        cloned,
        pulled: true,
        playerOnly: 0,
        chromeOnly: 0,
        pending: 0,
        pushed,
        failed,
        forced: opts.force,
      };
    } finally {
      await client.close();
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    writeSyncState({ version: LOCK_VERSION, ok: false, error, at: startedAt });
    throw e;
  } finally {
    if (locked) endSyncLock();
  }
}
