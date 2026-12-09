/**
 * Discogs: the deepest instrument-level personnel anywhere, plus release
 * notes that often read like liner notes. Free with a personal access token.
 *
 * Search first, then fetch the best-looking release and read its credits.
 * Credits can be scoped to track positions, so a release-wide list is filtered
 * down to the track we actually asked about.
 */
import {
  creditApplies,
  normaliseRole,
  similarity,
  type AlbumFacts,
  type Credit,
  type Note,
  type TrackFacts,
} from './credits.js';

const ROOT = 'https://api.discogs.com';
const USER_AGENT = 'ytm/1.6 ( https://github.com/RonHouben/youtube-music-cli )';

/** A personal access token from discogs.com/settings/developers. */
export function discogsToken(): string | undefined {
  const token = process.env.DISCOGS_TOKEN?.trim();
  return token || undefined;
}

let gate: Promise<void> = Promise.resolve();
let lastAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Authenticated Discogs allows 60 requests a minute; stay just under it. */
async function pace(): Promise<void> {
  const previous = gate;
  let release: () => void = () => {};
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  const wait = 1000 - (Date.now() - lastAt);
  if (wait > 0) await sleep(wait);
  lastAt = Date.now();
  release();
}

async function discogsGet<T>(path: string): Promise<T> {
  const token = discogsToken();
  if (!token) throw new Error('set DISCOGS_TOKEN to enable Discogs');
  await pace();
  const res = await fetch(`${ROOT}${path}`, {
    headers: {
      'User-Agent': USER_AGENT,
      Authorization: `Discogs token=${token}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(9000),
  });
  if (res.status === 429) throw new Error('discogs rate limited');
  if (!res.ok) throw new Error(`discogs ${res.status}`);
  return (await res.json()) as T;
}

interface DiscogsArtist {
  name?: string;
  anv?: string;
  role?: string;
  tracks?: string;
}

interface DiscogsTrack {
  position?: string;
  title?: string;
  duration?: string;
  extraartists?: DiscogsArtist[];
}

export interface DiscogsRelease {
  id?: number;
  title?: string;
  year?: number;
  released?: string;
  notes?: string;
  uri?: string;
  labels?: { name?: string; catno?: string }[];
  extraartists?: DiscogsArtist[];
  credits?: DiscogsArtist[];
  tracklist?: DiscogsTrack[];
}

interface DiscogsSearch {
  results?: { id?: number; title?: string; year?: string; master_id?: number }[];
}

export interface DiscogsResult {
  releaseId: number;
  url: string;
  album: AlbumFacts;
  credits: Credit[];
  notes: Note[];
}

/** Discogs disambiguates duplicate names ("Miles Davis (2)") and flags various. */
function cleanName(raw: string): string {
  return raw
    .replace(/\s*\(\d+\)\s*$/, '')
    .replace(/\s*\*\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanNotes(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const text = raw.replace(/\r/g, '').replace(/\n{2,}/g, '\n').replace(/[ \t]+/g, ' ').trim();
  return text || undefined;
}

/** Positions of the tracklist rows that name the track we want. */
function matchPositions(rows: DiscogsTrack[], title: string): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (!row.title) continue;
    if (similarity(row.title, title) >= 0.7 && row.position) out.push(row.position);
  }
  return out;
}

/**
 * Read one release into credits for the requested track. Pure, so the payload
 * shapes can be tested without the network.
 */
export function parseRelease(release: DiscogsRelease, title: string): DiscogsResult {
  const rows = release.tracklist ?? [];
  const positions = matchPositions(rows, title);
  const credits: Credit[] = [];

  const add = (credits2: DiscogsArtist[] | undefined) => {
    for (const artist of credits2 ?? []) {
      const name = cleanName(artist.name ?? artist.anv ?? '');
      const roleText = (artist.role ?? '').trim();
      if (!name || !roleText) continue;
      if (!creditApplies(artist.tracks, positions)) continue;
      const role = normaliseRole(roleText);
      // A Discogs credit with no recognisable role is still a credit worth
      // keeping; normaliseRole keeps the text as-is in that case.
      credits.push({ role: role.role, name, detail: role.detail, source: 'discogs' });
    }
  };

  add(release.extraartists);
  add(release.credits);
  for (const row of rows) {
    if (positions.includes(row.position ?? '') || !positions.length) add(row.extraartists);
  }

  const album: AlbumFacts = {
    title: release.title,
    year: release.released?.slice(0, 4) || (release.year ? String(release.year) : undefined),
    label: release.labels?.find((l) => l.name)?.name,
    catalog: release.labels?.find((l) => l.catno)?.catno,
    releaseDate: release.released,
    sources: ['discogs'],
  };

  const notes: Note[] = [];
  const prose = cleanNotes(release.notes);
  if (prose) notes.push({ kind: 'liner', source: 'discogs', text: prose });

  return {
    releaseId: release.id ?? 0,
    url: release.uri ?? (release.id ? `https://www.discogs.com/release/${release.id}` : ''),
    album,
    credits,
    notes,
  };
}

function searchQuery(track: TrackFacts, albumName?: string): string {
  const album = albumName ?? track.album;
  const params = new URLSearchParams({ type: 'release', per_page: '8' });
  params.set('artist', track.artist);
  if (album) params.set('release_title', album);
  else params.set('track', track.title);
  return params.toString();
}

/**
 * Best release for the track. Search rows only carry "Artist - Album", so the
 * shortlist is scored on that and the first release whose tracklist actually
 * names the track wins.
 */
export async function discogsInfo(track: TrackFacts, albumName?: string): Promise<DiscogsResult | null> {
  if (!discogsToken()) throw new Error('set DISCOGS_TOKEN to enable Discogs');
  const album = albumName ?? track.album;
  const search = await discogsGet<DiscogsSearch>(`/database/search?${searchQuery(track, album)}`);
  const results = (search.results ?? []).filter((r) => typeof r.id === 'number');
  if (!results.length) return null;

  const want = [track.artist, album].filter(Boolean).join(' - ');
  const ranked = results
    .map((result) => ({
      result,
      score:
        (album ? similarity(result.title ?? '', `${track.artist} - ${album}`) : 0) * 2 +
        similarity(result.title ?? '', want) +
        (result.year ? 0.2 : 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  for (const { result } of ranked) {
    const release = await discogsGet<DiscogsRelease>(`/releases/${result.id}`);
    const parsed = parseRelease(release, track.title);
    // A release without a tracklist match may still be right, but one with a
    // match is much more trustworthy: keep looking for it.
    if (parsed.credits.length && matchPositions(release.tracklist ?? [], track.title).length) {
      return parsed;
    }
  }

  // Nothing matched the tracklist exactly; fall back to the best release, which
  // still has release-wide credits and notes.
  const fallback = ranked[0];
  if (!fallback) return null;
  const release = await discogsGet<DiscogsRelease>(`/releases/${fallback.result.id}`);
  return parseRelease(release, track.title);
}
