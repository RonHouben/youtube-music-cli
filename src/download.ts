/**
 * Download one search target (song, album or playlist) through the app itself.
 *
 * Songs use the row menu on a search page. Albums and playlists do not offer
 * that menu item in search results, so they are opened by id and downloaded
 * from the header: an album has a "Download" button, a playlist has the item in
 * the header's Action menu.
 */
import type { Client } from './client.js';
import { primaryByline, type SearchResult } from './tui/search.js';
import type { DetailTrack } from './tui/details.js';

export type DownloadTarget =
  | { kind: 'song'; videoId: string; title?: string; artist?: string }
  | {
      kind: 'album';
      browseId?: string;
      playlistId?: string;
      title?: string;
      artist?: string;
    }
  | { kind: 'playlist'; playlistId: string; title?: string; artist?: string };

export interface DownloadOutcome {
  ok: boolean;
  /** downloaded, already_downloaded, started, not_found, no_download, … */
  action: string;
  message: string;
  /** Album/playlist id resolved from the page, when the target had none. */
  playlistId?: string;
  /** Video id actually downloaded; apps can match a slightly different release. */
  videoId?: string;
}

export interface DownloadOptions {
  /** Per-item wait cap; songs finish quickly, playlists can take a while. */
  timeoutMs?: number;
  onProgress?: (state: string) => void;
}

const SONG_ROWS = ['ytmusic-responsive-list-item-renderer', 'ytmusic-two-row-item-renderer'];
const HEADER_READY =
  "!!document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer')";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The selected search row, or the track selected under its detail panel. */
export function targetFromSearch(
  result: SearchResult,
  track?: DetailTrack | null,
): DownloadTarget | null {
  if (track) {
    return {
      kind: 'song',
      videoId: track.videoId,
      title: track.title,
      artist: track.artist ?? primaryByline(result.byline),
    };
  }
  if (result.kind === 'song') {
    if (!result.videoId) return null;
    return {
      kind: 'song',
      videoId: result.videoId,
      title: result.title,
      artist: primaryByline(result.byline),
    };
  }
  if (result.kind === 'album') {
    if (!result.browseId && !result.playlistId) return null;
    return {
      kind: 'album',
      browseId: result.browseId,
      playlistId: result.playlistId,
      title: result.title,
      artist: primaryByline(result.byline),
    };
  }
  if (!result.playlistId) return null;
  return {
    kind: 'playlist',
    playlistId: result.playlistId,
    title: result.title,
    artist: primaryByline(result.byline),
  };
}

/** Stable identity for dedupe and pending counts. */
export function targetKey(target: DownloadTarget): string {
  if (target.kind === 'song') return `song:${target.videoId}`;
  if (target.kind === 'playlist') return `playlist:${target.playlistId}`;
  return `album:${target.playlistId ?? target.browseId ?? target.title ?? ''}`;
}

export function describeTarget(target: DownloadTarget): string {
  const title = target.title?.trim();
  if (title) return `${target.kind} “${title}”`;
  if (target.kind === 'song') return `song ${target.videoId}`;
  if (target.kind === 'playlist') return `playlist ${target.playlistId}`;
  return `album ${target.playlistId ?? target.browseId ?? ''}`;
}

/** Download one target into the player the client is driving. */
export async function downloadTarget(
  client: Client,
  target: DownloadTarget,
  opts: DownloadOptions = {},
): Promise<DownloadOutcome> {
  // In tab mode menus only render in the foreground; the headless backend has
  // no window and ignores this.
  if (client.backend === 'tab') await client.activate();
  return target.kind === 'song'
    ? await downloadSong(client, target, opts)
    : await downloadPage(client, target, opts);
}

async function downloadSong(
  client: Client,
  target: Extract<DownloadTarget, { kind: 'song' }>,
  opts: DownloadOptions,
): Promise<DownloadOutcome> {
  const { videoId, title, artist } = target;
  const queries: string[] = [];
  const named = [title, artist].filter(Boolean).join(' ').trim();
  if (named) queries.push(named);
  if (!queries.includes(videoId)) queries.push(videoId);

  for (const query of queries) {
    opts.onProgress?.('searching…');
    if (!(await client.searchPage(query, 12000))) continue;
    for (const selector of SONG_ROWS) {
      const match = { title, artist, videoId };
      const res = await client.downloadRow(selector, match);
      if (!res.ok) continue;
      const downloadedId = res.videoId ?? target.videoId;
      if (res.action === 'already_downloaded') {
        return {
          ok: true,
          action: 'already_downloaded',
          message: 'already downloaded',
          videoId: downloadedId,
        };
      }
      opts.onProgress?.('downloading…');
      const waited = await client.waitRowDownload(selector, match, {
        timeoutMs: opts.timeoutMs ?? 5 * 60_000,
        onProgress: opts.onProgress,
      });
      return waited === 'downloaded'
        ? { ok: true, action: 'downloaded', message: 'downloaded', videoId: downloadedId }
        : { ok: true, action: 'started', message: 'download started', videoId: downloadedId };
    }
  }

  return {
    ok: false,
    action: 'not_found',
    message: `could not find “${title ?? videoId}” in search results`,
  };
}

/**
 * Download one exact video by loading its watch page and using the player
 * bar's Download action. Used when Chrome is quit for a push, where changing
 * playback in that profile is harmless; the search result may be a different
 * release with a different video id.
 */
export async function downloadSongExact(
  client: Client,
  target: Extract<DownloadTarget, { kind: 'song' }>,
  opts: DownloadOptions = {},
): Promise<DownloadOutcome> {
  const { videoId, title } = target;
  const ready =
    `(()=>{const t=document.querySelector('ytmusic-player-bar .title');` +
    `return !!t && t.textContent.trim().length>0 && location.href.includes('v=${videoId}');})()`;
  const opened = await client
    .navigate(
      `https://music.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      ready,
      30000,
    )
    .catch(() => false);
  if (!opened) {
    return {
      ok: false,
      action: 'page_failed',
      message: `could not open “${title ?? videoId}”`,
      videoId,
    };
  }

  // Give the page a moment to hydrate its local download index; opening the
  // menu too early shows "Download" even for a stored track.
  await sleep(1500);
  await client.pause().catch(() => undefined);
  const res = await client.downloadPlayerBarSong();
  if (res.action === 'already_downloaded') {
    return { ok: true, action: 'already_downloaded', message: 'already downloaded', videoId };
  }
  if (!res.ok) {
    return {
      ok: false,
      action: res.action,
      message: 'the player offered no Download action',
      videoId,
    };
  }
  opts.onProgress?.('downloading…');
  const waited = await client.waitPlayerBarDownload({
    timeoutMs: opts.timeoutMs ?? 5 * 60_000,
    onProgress: opts.onProgress,
  });
  return waited === 'downloaded'
    ? { ok: true, action: 'downloaded', message: 'downloaded', videoId }
    : { ok: true, action: 'started', message: 'download started', videoId };
}

async function downloadPage(
  client: Client,
  target: Extract<DownloadTarget, { kind: 'album' | 'playlist' }>,
  opts: DownloadOptions,
): Promise<DownloadOutcome> {
  const browseId =
    target.kind === 'playlist'
      ? `VL${target.playlistId}`
      : target.playlistId
        ? `VL${target.playlistId}`
        : target.browseId;
  if (!browseId) {
    return { ok: false, action: 'no_id', message: 'no album or playlist id' };
  }

  const needle = (target.title ?? '').trim().toLowerCase();
  const ready = needle
    ? `(()=>{const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer');` +
      `if(!h) return false; return (h.innerText||'').toLowerCase().includes(${JSON.stringify(needle)});})()`
    : HEADER_READY;

  opts.onProgress?.('opening…');
  let opened = await client
    .spa({ browseEndpoint: { browseId } }, ready, 20000)
    .catch(() => false);
  if (!opened) {
    const url =
      target.kind === 'playlist' || target.playlistId
        ? `https://music.youtube.com/playlist?list=${encodeURIComponent(
            target.playlistId ?? '',
          )}`
        : `https://music.youtube.com/browse/${encodeURIComponent(browseId)}`;
    opened = await client.navigate(url, ready, 20000).catch(() => false);
  }
  if (!opened) {
    return {
      ok: false,
      action: 'page_failed',
      message: `could not open ${describeTarget(target)}`,
    };
  }
  await sleep(600);

  const readPlaylistId = async (): Promise<string | undefined> => {
    if (target.playlistId) return target.playlistId;
    const href = (await client.tab.js<string>('location.href').catch(() => '')) ?? '';
    return /[?&]list=([A-Za-z0-9_-]+)/.exec(href)?.[1];
  };

  const state = await client.pageDownloadState().catch(() => null);
  if (state?.label && /^(downloaded|remove|delete)/i.test(state.label)) {
    return {
      ok: true,
      action: 'already_downloaded',
      message: 'already downloaded',
      playlistId: await readPlaylistId(),
    };
  }

  const res = await client.downloadPage({
    timeoutMs: opts.timeoutMs ?? 15 * 60_000,
    onProgress: opts.onProgress,
  });

  const playlistId = await readPlaylistId();

  if (!res.ok) {
    return {
      ok: false,
      action: res.action,
      message: res.message ?? `could not download ${describeTarget(target)}`,
      playlistId,
    };
  }
  return {
    ok: true,
    action: res.action,
    message: res.action === 'already_downloaded' ? 'already downloaded' : 'downloaded',
    playlistId,
  };
}
