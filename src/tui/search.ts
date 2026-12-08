/**
 * Search model for the TUI: catalog rows, library rows and downloaded rows are
 * ranked into one list, with duplicate releases merged across sources.
 */
import type { AlbumRef, PlaylistRef, SongRef } from '../api.js';
import type { OfflineReport } from '../offline.js';

export type ResultKind = 'song' | 'album' | 'playlist';

export interface SearchResult {
  kind: ResultKind;
  title: string;
  byline: string;
  /** Duration for songs, year for albums; may be empty. */
  meta: string;
  videoId?: string;
  /** Album browse id (MPREb…), resolved to a playlist id only when played. */
  browseId?: string;
  /** Directly playable album/playlist id (OLAK5uy… or PL…). */
  playlistId?: string;
  downloaded: boolean;
  library: boolean;
  /** Relevance for the query that produced this row. */
  score: number;
}

export interface LocalSources {
  downloads?: OfflineReport | null;
  albums?: AlbumRef[] | null;
  playlists?: PlaylistRef[] | null;
}

export const MAX_RESULTS = 30;

const GENERIC_BYLINE =
  /^(playlist|album|single|ep|mixtape|compilation|\d{4}|\d+\s+(songs?|tracks?|videos?))$/i;

/** Fold a title or name for matching: case and punctuation do not matter. */
export function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The artist/creator part of a byline such as "Artist • Album • 2020". */
export function primaryByline(byline: string): string {
  const parts = (byline ?? '')
    .split(/\s*[•·|]\s*/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.find((p) => !GENERIC_BYLINE.test(p)) ?? '';
}

/**
 * Relevance of one row: exact title, word-boundary prefix, substring, then
 * artist/creator matches. Zero means the row does not match at all.
 */
export function scoreMatch(query: string, title: string, byline: string): number {
  const q = normText(query);
  if (!q) return 0;
  const t = normText(title);
  const b = normText(primaryByline(byline));

  let score = 0;
  if (t) {
    if (t === q) score = 100;
    else if (t.startsWith(`${q} `)) score = 85;
    else if (t.startsWith(q)) score = 80;
    else if (t.includes(` ${q}`)) score = 60;
    else if (t.includes(q)) score = 40;
  }
  if (b) {
    if (b === q) score = Math.max(score, 70);
    else if (b.startsWith(q)) score = Math.max(score, 45);
    else if (b.includes(q)) score = Math.max(score, 25);
  }
  return score;
}

export function catalogResults(
  songs: SongRef[] = [],
  albums: AlbumRef[] = [],
  playlists: PlaylistRef[] = [],
): SearchResult[] {
  const out: SearchResult[] = [];
  for (const s of songs) {
    if (!s.title || !s.videoId) continue;
    out.push({
      kind: 'song',
      title: s.title,
      byline: s.artist ?? '',
      meta: s.duration ?? '',
      videoId: s.videoId,
      downloaded: false,
      library: false,
      score: 0,
    });
  }
  for (const a of albums) {
    if (!a.title || !a.browseId) continue;
    out.push({
      kind: 'album',
      title: a.title,
      byline: a.artist ?? '',
      meta: a.year ?? '',
      browseId: a.browseId,
      downloaded: false,
      library: false,
      score: 0,
    });
  }
  for (const p of playlists) {
    if (!p.title || !p.playlistId) continue;
    out.push({
      kind: 'playlist',
      title: p.title,
      byline: p.subtitle ?? '',
      meta: '',
      playlistId: p.playlistId,
      downloaded: false,
      library: false,
      score: 0,
    });
  }
  return out;
}

/**
 * Rows from your own data. Downloaded tracks/releases are always included; the
 * library only when `downloadedOnly` is false, which is the offline gate.
 */
export function localResults(
  sources: LocalSources,
  query: string,
  downloadedOnly = false,
): SearchResult[] {
  const out: SearchResult[] = [];
  const downloads = sources.downloads;

  for (const t of downloads?.tracks ?? []) {
    if (!t.id || !t.title) continue;
    out.push({
      kind: 'song',
      title: t.title,
      byline: t.artist ?? '',
      meta: '',
      videoId: t.id,
      downloaded: true,
      library: false,
      score: 0,
    });
  }
  for (const a of downloads?.albums ?? []) {
    if (!a.id || !a.title) continue;
    out.push({
      kind: a.id.startsWith('OLAK5uy_') ? 'album' : 'playlist',
      title: a.title,
      byline: a.artist ?? '',
      meta: '',
      playlistId: a.id,
      downloaded: true,
      library: false,
      score: 0,
    });
  }

  if (!downloadedOnly) {
    for (const a of sources.albums ?? []) {
      if (!a.title || !a.browseId) continue;
      out.push({
        kind: 'album',
        title: a.title,
        byline: a.artist ?? '',
        meta: a.year ?? '',
        browseId: a.browseId,
        downloaded: false,
        library: true,
        score: 0,
      });
    }
    for (const p of sources.playlists ?? []) {
      if (!p.title || !p.playlistId) continue;
      out.push({
        kind: 'playlist',
        title: p.title,
        byline: p.subtitle ?? '',
        meta: '',
        playlistId: p.playlistId,
        downloaded: false,
        library: true,
        score: 0,
      });
    }
  }

  return out.filter((r) => scoreMatch(query, r.title, r.byline) > 0);
}

function keyOf(r: SearchResult): string {
  if (r.kind === 'song' && r.videoId) return `song|id|${r.videoId}`;
  return `${r.kind}|${normText(r.title)}|${normText(primaryByline(r.byline))}`;
}

function merge(a: SearchResult, b: SearchResult): SearchResult {
  return {
    kind: a.kind,
    title: a.title || b.title,
    byline: a.byline || b.byline,
    meta: a.meta || b.meta,
    videoId: a.videoId ?? b.videoId,
    browseId: a.browseId ?? b.browseId,
    playlistId: a.playlistId ?? b.playlistId,
    downloaded: a.downloaded || b.downloaded,
    library: a.library || b.library,
    score: Math.max(a.score, b.score),
  };
}

const KIND_ORDER: Record<ResultKind, number> = { song: 0, album: 1, playlist: 2 };

/** Score, de-duplicate across sources and order a single relevance list. */
export function mergeAndRank(
  items: SearchResult[],
  query: string,
  limit = MAX_RESULTS,
): SearchResult[] {
  if (!query.trim()) return [];

  const merged = new Map<string, SearchResult>();
  for (const raw of items) {
    if (!raw.title) continue;
    const score = scoreMatch(query, raw.title, raw.byline);
    if (score <= 0) continue;
    const item = { ...raw, score };
    const key = keyOf(item);
    const prev = merged.get(key);
    merged.set(key, prev ? merge(prev, item) : item);
  }

  return [...merged.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.title.length - b.title.length ||
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
        Number(b.downloaded) - Number(a.downloaded) ||
        Number(b.library) - Number(a.library) ||
        a.title.localeCompare(b.title),
    )
    .slice(0, Math.max(1, limit));
}
