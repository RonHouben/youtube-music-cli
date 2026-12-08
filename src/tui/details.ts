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
import { parseClock } from '../time.js';
import { normText, type SearchResult } from './search.js';

export interface DetailTrack {
  title: string;
  artist?: string;
  /** Formatted as m:ss or h:mm:ss. */
  duration?: string;
  videoId: string;
}

export interface SearchDetail {
  /** Metadata lines shown above the track list. */
  heading: string[];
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

export async function loadSearchDetail(result: SearchResult): Promise<SearchDetail> {
  if (result.kind === 'song') {
    const heading = [result.byline, formatDuration(result.meta), result.album]
      .filter(Boolean)
      .join(' · ');
    return { heading: [heading || result.title], tracks: [] };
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
