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
  /** Album name for songs, when the catalog provides one. */
  album?: string;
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

/** Words that limit a search to one kind of result: `s:`, `album:` and so on. */
const KIND_FILTERS: Record<string, ResultKind> = {
  's:': 'song',
  'song:': 'song',
  'songs:': 'song',
  'a:': 'album',
  'album:': 'album',
  'albums:': 'album',
  'p:': 'playlist',
  'playlist:': 'playlist',
  'playlists:': 'playlist',
};

export const KIND_LABEL: Record<ResultKind, string> = {
  song: 'Songs',
  album: 'Albums',
  playlist: 'Playlists',
};

/** A filter word inside the raw query, in code points, end exclusive. */
export interface FilterSpan {
  start: number;
  end: number;
}

export interface ParsedQuery {
  /** What to match against titles (filters removed). */
  text: string;
  /** Only this kind of result, or every kind. */
  kind: ResultKind | null;
  /** Only results by this artist/creator (`@name`), or anyone. */
  artist: string | null;
  /** Where the filter words sit in the raw query, for highlighting. */
  spans: FilterSpan[];
}

/**
 * Split a search box query into its filters and the text to match.
 *
 * - `s:` / `song:`, `a:` / `album:`, `p:` / `playlist:` as a word of their
 *   own (anywhere) limit the results to that kind; the last one wins.
 * - `@` starts an artist filter that runs to the end of the query: `@miles
 *   davis` keeps only results by Miles Davis.
 *
 * Everything else is ordinary search text, so `s:pink` or `re:stacks` stay
 * as they are.
 */
export function parseQuery(raw: string): ParsedQuery {
  const chars = [...raw];
  const words: { word: string; start: number; end: number }[] = [];
  let i = 0;
  while (i < chars.length) {
    if (/\s/.test(chars[i])) {
      i++;
      continue;
    }
    const start = i;
    while (i < chars.length && !/\s/.test(chars[i])) i++;
    words.push({ word: chars.slice(start, i).join(''), start, end: i });
  }

  let kind: ResultKind | null = null;
  let artistAt: number | null = null;
  const text: string[] = [];
  const artist: string[] = [];
  const spans: FilterSpan[] = [];
  for (const w of words) {
    const filter = KIND_FILTERS[w.word.toLowerCase()];
    if (filter) {
      kind = filter;
      spans.push({ start: w.start, end: w.end });
      continue;
    }
    if (artistAt === null && w.word.startsWith('@')) {
      artistAt = w.start;
      if (w.word.length > 1) artist.push(w.word.slice(1));
      continue;
    }
    (artistAt === null ? text : artist).push(w.word);
  }
  if (artistAt !== null) {
    // The artist runs to the end; highlight it as one stretch, kind words
    // inside it included.
    spans.push({ start: artistAt, end: words[words.length - 1].end });
  }

  return {
    text: text.join(' '),
    kind,
    artist: artist.length ? artist.join(' ') : null,
    spans: spans.sort((a, b) => a.start - b.start),
  };
}

/** True when the query has something to search for besides filter words. */
export function hasTerms(q: ParsedQuery): boolean {
  return !!normText(q.text) || !!normText(q.artist ?? '');
}

/** What the catalog is asked for: the text plus the artist's name. */
export function catalogQuery(q: ParsedQuery): string {
  return [q.text, q.artist ?? ''].map((s) => s.trim()).filter(Boolean).join(' ');
}

/** Short description of the active filters, e.g. "Albums by Miles Davis". */
export function filterLabel(q: ParsedQuery): string {
  const artist = q.artist?.trim();
  if (q.kind && artist) return `${KIND_LABEL[q.kind]} by ${artist}`;
  if (q.kind) return KIND_LABEL[q.kind];
  if (artist) return `by ${artist}`;
  return '';
}

/**
 * Relevance of one row for a parsed query: zero when it is the wrong kind,
 * by someone else, or does not match the text.
 */
export function scoreResult(
  q: ParsedQuery,
  row: Pick<SearchResult, 'kind' | 'title' | 'byline' | 'meta'>,
): number {
  if (q.kind && row.kind !== q.kind) return 0;
  const artist = q.artist ? normText(q.artist) : '';
  if (artist && scoreMatch(artist, '', row.byline) <= 0) return 0;
  if (normText(q.text)) return scoreMatch(q.text, row.title, row.byline, row.meta);
  // Only an artist: everything by them, ranked by how well the name matches.
  return artist ? scoreMatch(artist, '', row.byline) : 0;
}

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

function tokensOf(s: string): string[] {
  return s ? s.split(' ').filter(Boolean) : [];
}

/** How many typos a token may contain and still be considered a match. */
function maxEdits(token: string): number {
  // Numbers are values, not words: a year off by one is a different year.
  if (/^\d+$/.test(token)) return 0;
  if (token.length < 3) return 0;
  return token.length < 7 ? 1 : 2;
}

/**
 * Bounded optimal-string-alignment distance (Levenshtein plus adjacent
 * transpositions): gives up as soon as the distance exceeds `max`, which keeps
 * fuzzy matching cheap when scanning a large library.
 */
function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  // Three rotating rows: dp[i-2], dp[i-1] and the row being filled. Keeping
  // them distinct matters: dp[i-2] is still read for transpositions.
  let prevPrev: number[] | null = null;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let cur = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (
        prevPrev &&
        j > 1 &&
        a[i - 1] === b[j - 2] &&
        a[i - 2] === b[j - 1]
      ) {
        d = Math.min(d, prevPrev[j - 2] + 1);
      }
      cur[j] = d;
      if (d < rowMin) rowMin = d;
    }
    if (rowMin > max) return max + 1;
    const recycled = prevPrev;
    prevPrev = prev;
    prev = cur;
    cur = recycled ?? new Array<number>(b.length + 1);
  }
  return prev[b.length] <= max ? prev[b.length] : max + 1;
}

/**
 * Relevance of one query token inside one field: exact word, word prefix,
 * substring, then a fuzzy word match with a small typo budget.
 */
function tokenScore(q: string, fieldTokens: string[]): number {
  let best = 0;
  for (const word of fieldTokens) {
    if (word === q) return 100;
    if (word.startsWith(q)) best = Math.max(best, q.length > 1 ? 80 : 60);
    else if (word.includes(q)) best = Math.max(best, 55);
  }
  if (best > 0) return best;

  const allowed = maxEdits(q);
  if (allowed > 0) {
    for (const word of fieldTokens) {
      if (Math.abs(word.length - q.length) > allowed) continue;
      const d = editDistance(q, word, allowed);
      if (d <= allowed) best = Math.max(best, 45 - 10 * d);
    }
  }
  return best;
}

const ARTIST_WEIGHT = 0.8;
const META_WEIGHT = 0.5;

/**
 * Relevance of one row against the whole query. Every token in the query must
 * match somewhere: the title, the artist/creator, or (more loosely) metadata
 * such as a year. Tokens can combine across fields and in any order, so
 * "miles blue" finds "Kind Of Blue" by Miles Davis, and each token tolerates
 * a couple of typos. Zero means the row does not match at all.
 */
export function scoreMatch(
  query: string,
  title: string,
  byline: string,
  meta = '',
): number {
  const q = normText(query);
  if (!q) return 0;
  const qTokens = tokensOf(q);

  const t = normText(title);
  const b = normText(primaryByline(byline));
  const tTokens = tokensOf(t);
  const bTokens = tokensOf(b);
  const mTokens = tokensOf(normText(meta));

  let total = 0;
  for (const qt of qTokens) {
    let score = tokenScore(qt, tTokens);
    if (score < 100 && bTokens.length) {
      score = Math.max(score, ARTIST_WEIGHT * tokenScore(qt, bTokens));
    }
    if (score <= 0 && mTokens.length) {
      score = META_WEIGHT * tokenScore(qt, mTokens);
    }
    if (score <= 0) return 0;
    total += score;
  }

  // Reward the query appearing as a phrase in the title, not just word by word.
  let bonus = 0;
  if (t === q) bonus = 100;
  else if (t.startsWith(q)) bonus = 60;
  else if (t.includes(` ${q}`)) bonus = 30;

  return Math.round(total / qTokens.length + bonus);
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
      album: s.album,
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

  const parsed = parseQuery(query);
  return out.filter((r) => scoreResult(parsed, r) > 0);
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
    album: a.album ?? b.album,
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
  const parsed = parseQuery(query);
  if (!hasTerms(parsed)) return [];

  const merged = new Map<string, SearchResult>();
  for (const raw of items) {
    if (!raw.title) continue;
    const score = scoreResult(parsed, raw);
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
