/**
 * Offline (downloaded) library inspection.
 *
 * YouTube Music keeps downloads on the device: the app serves the
 * `FEmusic_offline*` views from a local entity store and never calls InnerTube
 * for them. Two IndexedDB databases hold the data:
 *
 *   yt-player-local-media:<account>   -> index keys "<videoId>|a" / "<videoId>|v"
 *   PersistentEntityStoreDb:<account> -> EntityStore rows; playlist keys embed
 *                                        the album/playlist id
 *
 * Enumerating keys is one page-level query and needs neither the UI nor the
 * blob store (the 13 GB of media). Titles are not stored readably, so names
 * come from the app's local downloads views when the player is usable; a
 * Chrome profile can always be read through a temporary headless browser.
 */
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHROME, Cdp, headlessStatus } from './cdp.js';
import { chromeProfileDir } from './chrome-cookies.js';
import type { Client } from './client.js';

export interface NamedItem {
  id: string | null;
  title?: string;
  artist?: string;
}

export type OfflineSource = 'player' | 'chrome-profile';

export interface OfflineReport {
  albums: NamedItem[];
  tracks: NamedItem[];
  counts: { albums: number; tracks: number };
  /** True when titles came from the downloads views rather than bare IDs. */
  named: boolean;
  source: OfflineSource;
  /** IndexedDB databases that were found, for diagnostics. */
  databases: string[];
}

export interface OfflineOptions {
  names?: boolean;
  albums?: boolean;
  tracks?: boolean;
  /** auto (default) prefers the player, then the Chrome profile. */
  source?: 'auto' | OfflineSource;
  /** Chrome profile directory to read (default: your Chrome profile). */
  profile?: string;
}

interface Scan {
  state: 'done' | 'error' | 'running';
  error?: string;
  databases?: string[];
  mediaKeys?: string[];
  entityKeys?: string[];
}

interface JsTab {
  js<T = unknown>(expression: string): Promise<T | null>;
}

const SCAN_START = `(()=>{
  try {
    if (!/(^|\\.)music\\.youtube\\.com$/i.test(location.hostname)) {
      window.__ytmDownloadsScan = {
        state: 'error',
        error: 'the player page is not on music.youtube.com (on ' + location.hostname + ')'
      };
      return true;
    }
  } catch (e) { /* fall through to the scan */ }
  window.__ytmDownloadsScan = { state: 'running' };
  (async () => {
    try {
      const open = (name) => new Promise((res, rej) => {
        const r = indexedDB.open(name);
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const keysOf = async (db, store) => new Promise((res, rej) => {
        const q = db.transaction(store).objectStore(store).getAllKeys();
        q.onsuccess = () => res(q.result.map(String));
        q.onerror = () => rej(q.error);
      });
      const dbs = await indexedDB.databases();
      const names = dbs.map((d) => d.name).filter(Boolean);
      const mediaName = names.find((n) => n.startsWith('yt-player-local-media:'));
      const entityName = names.find((n) => n.startsWith('PersistentEntityStoreDb:'));
      let mediaKeys = [];
      if (mediaName) {
        const db = await open(mediaName);
        mediaKeys = await keysOf(db, 'index');
        db.close();
      }
      let entityKeys = [];
      if (entityName) {
        const db = await open(entityName);
        entityKeys = await keysOf(db, 'EntityStore');
        db.close();
      }
      window.__ytmDownloadsScan = { state: 'done', databases: names, mediaKeys, entityKeys };
    } catch (e) {
      window.__ytmDownloadsScan = { state: 'error', error: String((e && e.stack) || e) };
    }
  })();
  return true;
})()`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const debug = process.env.YTM_DEBUG
  ? (...args: unknown[]) => console.error('[offline]', ...args)
  : () => undefined;

/** Playlist/album IDs are embedded in the entity key's protobuf bytes. */
export function decodePlaylistKey(key: string): string | null {
  let k = key;
  try {
    if (k.includes('%')) k = decodeURIComponent(k);
  } catch {
    /* leave it */
  }
  k = k.replace(/-/g, '+').replace(/_/g, '/');
  const pad = k.length % 4;
  if (pad) k += '='.repeat(4 - pad);
  let bin: string;
  try {
    bin = Buffer.from(k, 'base64').toString('latin1');
  } catch {
    return null;
  }
  const m = bin.match(/(OLAK5uy_[A-Za-z0-9_-]{10,}|PL[A-Za-z0-9_-]{10,})/);
  return m ? m[1] : null;
}

/** Media index keys look like `<videoId>|a` (audio) and `<videoId>|v` (video). */
export function parseMediaKeys(keys: string[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    const m = /^(.+)\|a$/.exec(key);
    if (m) out.add(m[1]);
  }
  return [...out];
}

/** Unique album/playlist ids recoverable from the entity keys. */
export function parseEntityKeys(keys: string[]): string[] {
  const out = new Set<string>();
  for (const key of keys) {
    const id = decodePlaylistKey(key);
    if (id) out.add(id);
  }
  return [...out];
}

async function scan(tab: JsTab): Promise<Scan> {
  await tab.js(SCAN_START);
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const s = await tab.js<Scan>('window.__ytmDownloadsScan');
    if (s?.state === 'done') return s;
    if (s?.state === 'error') throw new Error(`could not read offline storage: ${s.error}`);
    await sleep(200);
  }
  throw new Error('timed out reading offline storage');
}

// ------------------------------------------------------------ Chrome profile

const LEVELDB = 'https_music.youtube.com_0.indexeddb.leveldb';

function originDbPath(profile: string): string {
  return join(profile, 'IndexedDB', LEVELDB);
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function versionOf(port: number): Promise<any | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function pageTarget(port: number): Promise<any | null> {
  try {
    const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[];
    return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) ?? null;
  } catch {
    return null;
  }
}

/**
 * Read a Chrome profile's downloads without touching the running browser:
 * copy the origin's IndexedDB metadata (~24 MB, not the media blobs) into a
 * throwaway profile, let a headless Chrome open it, and read the keys.
 */
export async function readChromeOffline(profile = chromeProfileDir()): Promise<Scan> {
  const dbPath = originDbPath(profile);
  if (!existsSync(dbPath)) {
    throw new Error(`no downloads database in ${profile}`);
  }

  const tmp = mkdtempSync(join(tmpdir(), 'ytm-offline-'));
  const target = join(tmp, 'Default', 'IndexedDB', LEVELDB);
  const port = await freePort();
  let child: ReturnType<typeof spawn> | null = null;
  let browser: Cdp | null = null;

  try {
    cpSync(dbPath, target, { recursive: true });
    debug('profile', profile, 'copied', readdirSync(target).length, 'files');
    for (const lock of ['LOCK', 'lockfile']) {
      try {
        unlinkSync(join(target, lock));
      } catch {
        /* not there */
      }
    }

    child = spawn(
      CHROME,
      [
        '--headless=new',
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${tmp}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();

    const deadline = Date.now() + 15000;
    let version: any = null;
    while (Date.now() < deadline && !(version = await versionOf(port))) await sleep(200);
    if (!version) throw new Error('headless Chrome did not start for the profile read');
    browser = await Cdp.connect(version.webSocketDebuggerUrl);

    // Chrome initialises the profile asynchronously; a short grace period is
    // enough now that the copied database is in the right place.
    await sleep(400);

    let page: any = null;
    while (Date.now() < deadline && !(page = await pageTarget(port))) await sleep(200);
    if (!page) throw new Error('headless Chrome opened no page');

    const cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCookie', {
      name: 'SOCS',
      value: 'CAI',
      domain: '.youtube.com',
      path: '/',
      secure: true,
      httpOnly: true,
    });
    await cdp.send('Page.navigate', { url: 'https://music.youtube.com/robots.txt' });
    for (let i = 0; i < 60; i++) {
      const href = (await cdp.evaluate<string>('location.href').catch(() => '')) ?? '';
      const ready = await cdp.evaluate<string>('document.readyState').catch(() => null);
      if (href.includes('music.youtube.com') && ready === 'complete') break;
      await sleep(100);
    }
    debug('page', await cdp.evaluate<string>('location.href').catch(() => null));
    await sleep(300);

    const tab: JsTab = { js: (expr) => cdp.evaluate<any>(expr).then((v) => v ?? null) };
    const result = await scan(tab);
    debug('scan', result.state, 'dbs', result.databases, 'media', result.mediaKeys?.length, 'entity', result.entityKeys?.length);
    return result;
  } finally {
    await browser?.send('Browser.close', {}, 4000).catch(() => undefined);
    try {
      child?.kill();
    } catch {
      /* gone */
    }
    await sleep(200);
    debug('tmp', tmp);
    if (!process.env.YTM_KEEP_TMP) rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------ app views

const READY = `(()=>{const n=document.querySelectorAll('ytmusic-two-row-item-renderer,ytmusic-responsive-list-item-renderer').length;
  return n > 0 || !!document.querySelector('ytmusic-background-promo-renderer,ytmusic-message-renderer');})()`;

async function expand(client: Client): Promise<void> {
  let prev = -1;
  for (let i = 0; i < 8; i++) {
    const n =
      (await client.tab.js<number>(
        "document.querySelectorAll('ytmusic-two-row-item-renderer,ytmusic-responsive-list-item-renderer').length",
      )) ?? 0;
    if (n === prev) break;
    prev = n;
    await client.tab.js("(()=>{window.scrollTo(0,document.documentElement.scrollHeight);return 's';})()");
    await sleep(600);
  }
}

const ALBUM_ITEMS = `(()=>{
  const out=[];
  for (const el of document.querySelectorAll('ytmusic-two-row-item-renderer')) {
    const lines=(el.innerText||'').split('\\n').map((s)=>s.trim()).filter(Boolean);
    if (!lines.length) continue;
    const a=el.querySelector('a[href]')||el.closest('a[href]');
    let id=null;
    if (a) {
      const href=a.getAttribute('href')||'';
      const m=href.match(/[?&]list=([A-Za-z0-9_-]+)/)||href.match(/browse\\/([A-Za-z0-9_-]+)/);
      if (m) id=m[1];
    }
    const artist=lines.slice(1).find((l)=>l!=='Album'&&l!=='EP'&&l!=='Single');
    out.push({id, title:lines[0], artist});
  }
  return out;
})()`;

const TRACK_ITEMS = `(()=>{
  const out=[];
  for (const el of document.querySelectorAll('ytmusic-responsive-list-item-renderer')) {
    const lines=(el.innerText||'').split('\\n').map((s)=>s.trim()).filter(Boolean);
    if (!lines.length) continue;
    const a=el.querySelector('a[href*="watch?v="]');
    let id=null;
    if (a) {
      const m=(a.getAttribute('href')||'').match(/[?&]v=([A-Za-z0-9_-]+)/);
      if (m) id=m[1];
    }
    out.push({ id, title: lines[0], artist: (lines[1] ?? '').split('•').pop()?.trim() });
  }
  return out;
})()`;

/** Merge names from a downloads view onto the stored ids; never adds or drops rows. */
export function annotate(
  stored: NamedItem[],
  rows: NamedItem[],
): { items: NamedItem[]; matched: number } {
  const byId = new Map<string, NamedItem>();
  for (const row of rows) if (row.id) byId.set(row.id, row);
  let matched = 0;
  const items = stored.map((it) => {
    const hit = it.id ? byId.get(it.id) : undefined;
    if (!hit) return it;
    matched++;
    return { ...it, title: hit.title ?? it.title, artist: hit.artist ?? it.artist };
  });
  return { items, matched };
}

async function readView(client: Client, browseId: string, itemsJs: string): Promise<NamedItem[]> {
  const ok = await client.spa({ browseEndpoint: { browseId } }, READY, 15000).catch(() => false);
  if (!ok) return [];
  await expand(client);
  const items = (await client.tab.js<NamedItem[]>(itemsJs)) ?? [];
  const seen = new Set<string>();
  return items.filter((it) => {
    const key = it.id || it.title || '';
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return Boolean(it.title);
  });
}

// ------------------------------------------------------------ orchestration

function build(found: Scan): { albums: NamedItem[]; tracks: NamedItem[] } {
  const tracks = parseMediaKeys(found.mediaKeys ?? []).map((id) => ({ id }));
  const albums = parseEntityKeys(found.entityKeys ?? []).map((id) => ({ id }));
  return { albums, tracks };
}

function isEmpty(found: Scan): boolean {
  return !parseMediaKeys(found.mediaKeys ?? []).length && !parseEntityKeys(found.entityKeys ?? []).length;
}

export async function listOffline(
  client: Client,
  opts: OfflineOptions = {},
): Promise<OfflineReport> {
  const wantAlbums = opts.albums !== false;
  const wantTracks = opts.tracks !== false;
  const mode = opts.source ?? 'auto';

  let found: Scan | null = null;
  let source: OfflineSource = 'player';
  let playerError: unknown = null;

  if (mode !== 'chrome-profile') {
    const usable = client.backend !== 'headless'
      ? true
      : await headlessStatus()
          .then((s) => Boolean(s.running && s.signedIn))
          .catch(() => false);
    if (usable) {
      try {
        found = await scan(client.tab);
        if (mode === 'player' || !isEmpty(found)) source = 'player';
      } catch (e) {
        playerError = e;
        if (mode === 'player') throw e;
      }
    }
  }
  if (mode === 'player' && !found) {
    // Forcing the player must never silently read someone else's store: the
    // offline gate needs the player that actually holds the files.
    if (playerError) throw playerError;
    throw new Error(
      'the player is not usable (not running or not signed in); start it with "ytm browser start" or use --tab',
    );
  }
  if (mode !== 'player' && (!found || isEmpty(found))) {
    try {
      found = await readChromeOffline(opts.profile);
      source = 'chrome-profile';
    } catch (e) {
      if (playerError) throw playerError;
      throw e;
    }
  }

  if (!found) throw new Error('no offline storage to read');

  let { albums, tracks } = build(found);
  if (!wantAlbums) albums = [];
  if (!wantTracks) tracks = [];
  let named = false;

  if (source === 'player' && opts.names !== false) {
    try {
      // The views only *name* what is stored: rows are merged by id, never
      // substituted, so a view that did not load cannot invent an item (or
      // silently drop one) when the page still shows something else.
      if (wantAlbums) {
        const ui = await readView(client, 'FEmusic_offline_releases', ALBUM_ITEMS);
        const res = annotate(albums, ui);
        albums = res.items;
        named = named || res.matched > 0;
      }
      if (wantTracks) {
        const ui = await readView(client, 'FEmusic_offline_songs', TRACK_ITEMS);
        const res = annotate(tracks, ui);
        tracks = res.items;
        named = named || res.matched > 0;
      }
    } catch {
      /* fall back to the stored IDs */
    }
  }

  return {
    albums,
    tracks,
    counts: { albums: albums.length, tracks: tracks.length },
    named,
    source,
    databases: found.databases ?? [],
  };
}

export function reportJson(report: OfflineReport): Record<string, unknown> {
  const item = (it: NamedItem) => ({
    id: it.id ?? null,
    title: it.title ?? null,
    artist: it.artist ?? null,
  });
  return {
    source: report.source,
    named: report.named,
    counts: { albums: report.counts.albums, tracks: report.counts.tracks },
    albums: report.albums.map(item),
    tracks: report.tracks.map(item),
    databases: report.databases,
  };
}

// ------------------------------------------------------------ offline gate

/** Normalised album title, for matching stored albums that have no playlist id. */
export function normTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export interface OfflineIndex {
  /** Downloaded track ids (video ids). */
  tracks: Set<string>;
  /** Downloaded album/playlist ids (OLAK5uy_…, PL…). */
  albums: Set<string>;
  /** Normalised titles of downloaded albums, when the player can name them. */
  albumTitles: Set<string>;
  named: boolean;
  source: OfflineSource;
  counts: { albums: number; tracks: number };
}

export function buildIndex(report: OfflineReport): OfflineIndex {
  const ids = (items: NamedItem[]) =>
    items.map((it) => it.id).filter((id): id is string => Boolean(id));
  return {
    tracks: new Set(ids(report.tracks)),
    albums: new Set(ids(report.albums)),
    albumTitles: new Set(
      report.albums.map((it) => it.title).filter((t): t is string => Boolean(t)).map(normTitle),
    ),
    named: report.named,
    source: report.source,
    counts: { ...report.counts },
  };
}

/** Downloads that exist elsewhere than the player being driven (for hints). */
async function elsewhere(tab: boolean): Promise<string> {
  try {
    const found = await readChromeOffline();
    const tracks = parseMediaKeys(found.mediaKeys ?? []).length;
    const albums = parseEntityKeys(found.entityKeys ?? []).length;
    if (!tracks && !albums) return '';
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
    const how = tab
      ? 'turn on "View → Developer → Allow JavaScript from Apple Events" in Chrome'
      : 'run with --tab';
    return ` Your Chrome profile holds ${plural(tracks, 'downloaded track')} and ${plural(
      albums,
      'album',
    )}; ${how} to play those.`;
  } catch {
    return '';
  }
}

/**
 * The offline gate: the downloads of the player we are driving, or a clear
 * error. Reads only ids unless `names` is set (album titles cost two view loads).
 */
export async function loadOfflineIndex(
  client: Client,
  opts: { names?: boolean } = {},
): Promise<OfflineIndex> {
  let report: OfflineReport;
  try {
    report = await listOffline(client, {
      names: opts.names === true,
      albums: true,
      tracks: true,
      source: 'player',
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const hint = /Apple Events/.test(msg) ? '' : await elsewhere(client.backend === 'tab');
    throw new Error(`${msg.replace(/\.$/, '')}.${hint}`);
  }
  if (!report.counts.albums && !report.counts.tracks) {
    const hint = await elsewhere(client.backend === 'tab');
    throw new Error(
      `no downloads in the player being driven.${hint || ' Download something first.'}`,
    );
  }
  const index = buildIndex(report);
  if (!index.tracks.size && !index.albums.size) {
    throw new Error('could not read any downloaded ids from the player storage');
  }
  return index;
}
