/**
 * Import YouTube Music downloads from the user's Chrome profile into the
 * headless player profile.
 *
 * Downloads are stored per browser profile, not on YouTube's servers, so the
 * two profiles cannot see each other's files. APFS cloning makes copying the
 * (often multi-GB) media store cheap; the result is a point-in-time snapshot,
 * so the sync is repeated when the TUI starts.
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
import { dirname, join } from 'node:path';
import { HEADLESS_PROFILE, headlessStatus, startHeadless, stopHeadless } from './cdp.js';
import { chromeProfileDir } from './chrome-cookies.js';
import { Client } from './client.js';
import {
  listOffline,
  loadOfflineIndex,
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

export interface SyncResult {
  upToDate: boolean;
  chromeProfile: string;
  playerProfile: string;
  albums: number;
  tracks: number;
  /** True when the media store was cloned instead of byte-copied. */
  cloned: boolean;
}

/**
 * True when every download Chrome has is already in the player store. Extra
 * player-only downloads do not force a sync, so headless downloads survive.
 */
async function alreadySynced(): Promise<boolean> {
  let chrome;
  try {
    chrome = await readChromeOffline();
  } catch {
    return false;
  }
  const chromeTracks = parseMediaKeys(chrome.mediaKeys ?? []);
  const chromeAlbums = parseEntityKeys(chrome.entityKeys ?? []);
  if (!chromeTracks.length && !chromeAlbums.length) return false;

  const client = new Client('headless');
  try {
    const player = await loadOfflineIndex(client);
    return (
      chromeTracks.every((id) => player.tracks.has(id)) &&
      chromeAlbums.every((id) => player.albums.has(id))
    );
  } catch {
    return false;
  } finally {
    await client.close();
  }
}

/**
 * Replace the headless player's YouTube Music IndexedDB (and media blobs) with
 * a snapshot of Chrome's. The Chrome profile is only read.
 *
 * With `check`, the expensive swap is skipped when Chrome has nothing new;
 * the TUI uses that for its background startup sync.
 */
export async function syncChromeDownloads(opts: { check?: boolean } = {}): Promise<SyncResult> {
  const startedAt = new Date().toISOString();
  let locked = false;

  try {
    beginSyncLock();
    locked = true;

    const chromeProfile = chromeProfileDir();
    const chrome = originDirs(chromeProfile);
    if (!existsSync(chrome.leveldb) || !existsSync(chrome.blob)) {
      if (opts.check) {
        writeSyncState({ version: LOCK_VERSION, ok: true, upToDate: true, at: startedAt });
        return {
          upToDate: true,
          chromeProfile,
          playerProfile: HEADLESS_PROFILE,
          albums: 0,
          tracks: 0,
          cloned: false,
        };
      }
      throw new Error(
        `no YouTube Music downloads storage in ${chromeProfile} (looked for ${ORIGIN}.leveldb/.blob)`,
      );
    }

    const player = originDirs(join(HEADLESS_PROFILE, 'Default'));

    if (opts.check && (await alreadySynced())) {
      writeSyncState({ version: LOCK_VERSION, ok: true, upToDate: true, at: startedAt });
      return {
        upToDate: true,
        chromeProfile,
        playerProfile: HEADLESS_PROFILE,
        albums: 0,
        tracks: 0,
        cloned: false,
      };
    }

    // From here on the player is stopped and replaced.
    setSyncPhase('syncing');
    mkdirSync(dirname(player.leveldb), { recursive: true });
    if ((await headlessStatus()).running) await stopHeadless();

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
        albums: report.counts.albums,
        tracks: report.counts.tracks,
        at: startedAt,
      });
      return {
        upToDate: false,
        chromeProfile,
        playerProfile: HEADLESS_PROFILE,
        albums: report.counts.albums,
        tracks: report.counts.tracks,
        cloned,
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
