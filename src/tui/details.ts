/**
 * Detail panel content for the selected search result: metadata plus the first
 * few tracks of an album or playlist.
 */
import {
  albumDetails,
  playlistDetails,
  playlistTracks,
  type SongRef,
} from '../api.js';
import { readJson, writeJson } from '../cache.js';
import { formatDate, groupCredits } from '../credits.js';
import { songInfo } from '../info.js';
import { parseClock } from '../time.js';
import { normText, type SearchResult } from './search.js';

export interface DetailTrack {
  title: string;
  artist?: string;
  /** Formatted as m:ss or h:mm:ss. */
  duration?: string;
  videoId: string;
}

/** A non-track line in the detail panel: recording facts and personnel. */
export interface DetailLine {
  text: string;
  tone?: 'meta' | 'credit' | 'fact' | 'note';
}

export interface SearchDetail {
  /** Metadata lines shown above the track list. */
  heading: string[];
  /** Lines shown under the heading, before any tracks. */
  lines?: DetailLine[];
  tracks: DetailTrack[];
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

function secondsOf(value?: string): number | null {
  if (!value) return null;
  try {
    return Math.max(0, parseClock(value));
  } catch {
    return null;
  }
}

function formatDuration(value?: string): string | undefined {
  const seconds = secondsOf(value);
  return seconds === null ? undefined : clock(seconds);
}

function mapTracks(tracks: SongRef[]): DetailTrack[] {
  const out: DetailTrack[] = [];
  for (const track of tracks) {
    if (!track.videoId) continue;
    out.push({
      title: track.title,
      artist: track.artist || undefined,
      duration: formatDuration(track.duration),
      videoId: track.videoId,
    });
  }
  return out;
}

/** Total runtime, prefixed with ≈ when any track has no known duration. */
function runtimeOf(tracks: SongRef[]): string | undefined {
  let total = 0;
  let missing = false;
  for (const track of tracks) {
    const seconds = secondsOf(track.duration);
    if (seconds === null) missing = true;
    else total += seconds;
  }
  if (!total) return undefined;
  return `${missing ? '≈' : ''}${clock(total)}`;
}

export function detailKey(result: SearchResult): string {
  if (result.kind === 'song' && result.videoId) return `song|${result.videoId}`;
  const fallback = `${normText(result.title)}|${normText(result.byline)}`;
  if (result.kind === 'album') {
    return `album|${result.browseId ?? result.playlistId ?? fallback}`;
  }
  if (result.kind === 'playlist') {
    return `playlist|${result.playlistId ?? result.browseId ?? fallback}`;
  }
  return fallback;
}

/** Personnel and recording facts for a song row, however far the lookup gets. */
async function songLines(
  result: SearchResult,
  opts: { cacheOnly?: boolean } = {},
): Promise<DetailLine[]> {
  if (!result.videoId) return [];
  let info: Awaited<ReturnType<typeof songInfo>>;
  try {
    info = await songInfo(
      {
        videoId: result.videoId,
        title: result.title,
        artist: result.byline,
        album: result.album,
      },
      { cacheOnly: opts.cacheOnly },
    );
  } catch (e) {
    return [{ text: `credits unavailable: ${e instanceof Error ? e.message : String(e)}`, tone: 'note' }];
  }

  const lines: DetailLine[] = [];
  const rec = info.recording;
  const recorded = formatDate(rec?.date);
  if (recorded || rec?.studio) {
    const where = rec?.studio ? ` · ${rec.studio}` : '';
    lines.push({ text: `Recorded ${recorded ?? 'date unknown'}${where}`, tone: 'meta' });
  }

  // The panel is inline, so long sessions get a cap and an overflow line; the
  // `i` card on the player shows the whole list.
  const groups = groupCredits(info.credits);
  const cap = 12;
  for (const group of groups.slice(0, cap)) {
    const label = group.detail ? `${group.role} · ${group.detail}` : group.role;
    lines.push({ text: `${label} — ${group.names.join(', ')}`, tone: 'credit' });
  }
  if (groups.length > cap) {
    lines.push({ text: `… ${groups.length - cap} more (press i on the player)`, tone: 'note' });
  }

  for (const fact of info.notes.filter((n) => n.kind === 'fact').slice(0, 3)) {
    lines.push({ text: `★ ${fact.text}`, tone: 'fact' });
  }
  if (!lines.length) lines.push({ text: 'no credits found', tone: 'note' });
  return lines;
}

export interface DetailOptions {
  /** Never touch the network; answer from the caches only. */
  cacheOnly?: boolean;
  /** Set false to leave the detail cache untouched (tests). */
  cache?: boolean;
}

/*
 * Album and playlist expansions cost a browse request each, and their track
 * lists do not change, so they are kept on disk next to the song cache. Songs
 * have their own persistent entry in src/info.ts and are not duplicated here.
 */
const DETAIL_FILE = 'search-details.json';
const DETAIL_VERSION = 1;
const DETAIL_TTL = 30 * 24 * 60 * 60 * 1000;

interface DetailStore {
  version: number;
  entries: Record<string, { at: number; data: SearchDetail }>;
}

function readDetailStore(): DetailStore {
  const store = readJson<DetailStore>(DETAIL_FILE, {
    version: DETAIL_VERSION,
    entries: {},
  });
  return store.version === DETAIL_VERSION ? store : { version: DETAIL_VERSION, entries: {} };
}

function cachedDetail(key: string): SearchDetail | undefined {
  const hit = readDetailStore().entries[key];
  if (!hit || Date.now() - hit.at > DETAIL_TTL) return undefined;
  return hit.data;
}

function storeDetail(key: string, data: SearchDetail): void {
  const store = readDetailStore();
  store.entries[key] = { at: Date.now(), data };
  const all = Object.entries(store.entries);
  if (all.length > 500) {
    all.sort((a, b) => a[1].at - b[1].at);
    for (const [old] of all.slice(0, all.length - 500)) delete store.entries[old];
  }
  writeJson(DETAIL_FILE, store);
}

export async function loadSearchDetail(
  result: SearchResult,
  opts: DetailOptions = {},
): Promise<SearchDetail> {
  // A song's credits belong to the track cache, not the page cache.
  if (result.kind === 'song') return buildDetail(result, opts);

  const key = detailKey(result);
  if (opts.cache !== false) {
    const hit = cachedDetail(key);
    if (hit) return hit;
  }
  if (opts.cacheOnly) {
    return {
      heading: [result.title],
      lines: [{ text: 'offline: not cached yet', tone: 'note' }],
      tracks: [],
    };
  }
  const detail = await buildDetail(result, opts);
  if (opts.cache !== false) storeDetail(key, detail);
  return detail;
}

async function buildDetail(
  result: SearchResult,
  opts: DetailOptions = {},
): Promise<SearchDetail> {
  if (result.kind === 'song') {
    const heading = [result.byline, formatDuration(result.meta), result.album]
      .filter(Boolean)
      .join(' · ');
    return {
      heading: [heading || result.title],
      lines: await songLines(result, opts),
      tracks: [],
    };
  }

  if (result.kind === 'album') {
    let artist = result.byline;
    let year = result.meta;
    let songs: SongRef[] = [];

    if (result.browseId) {
      const album = await albumDetails(result.browseId);
      artist = album.artist || artist;
      year = album.year || year;
      songs = album.tracks;
    } else if (result.playlistId) {
      songs = await playlistTracks(result.playlistId);
    }

    const tracks = mapTracks(songs);
    const parts = [artist, year];
    if (tracks.length) {
      parts.push(`${tracks.length} track${tracks.length === 1 ? '' : 's'}`);
      const runtime = runtimeOf(songs);
      if (runtime) parts.push(runtime);
    }
    return {
      heading: [parts.filter(Boolean).join(' · ') || result.title],
      tracks,
    };
  }

  let creator = result.byline;
  let count = 0;
  let songs: SongRef[] = [];
  let playlistRuntime: string | undefined;

  if (result.playlistId) {
    const playlist = await playlistDetails(result.playlistId);
    creator = playlist.subtitle || creator;
    songs = playlist.tracks;
    count = playlist.count ?? songs.length;
    playlistRuntime = playlist.runtime;
  }
  count = count || songs.length;

  const tracks = mapTracks(songs);
  const complete = tracks.length >= count;
  const parts = [creator];
  if (count) parts.push(`${count} track${count === 1 ? '' : 's'}`);
  if (playlistRuntime) parts.push(playlistRuntime);
  else if (complete) {
    const runtime = runtimeOf(songs);
    if (runtime) parts.push(runtime);
  }
  return {
    heading: [parts.filter(Boolean).join(' · ') || result.title],
    tracks,
  };
}
