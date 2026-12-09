/**
 * Song information: who played what, when it was recorded, and the prose that
 * makes a track interesting.
 *
 * Three tiers, merged into one answer:
 *   YouTube Music  — album blurb, artist bio, the label's delivery metadata
 *   MusicBrainz    — perform relationships with instruments, session dates
 *   Discogs        — deep personnel, release labels and liner notes
 *
 * Everything is best-effort: a source that is unavailable, unconfigured or slow
 * contributes nothing and says so in `sources`; the command still answers.
 */
import { searchSongs, songById, songLinks, type SongLinks } from './api.js';
import { readJson, writeJson } from './cache.js';
import {
  mergeCredits,
  normName,
  similarity,
  type AlbumFacts,
  type Credit,
  type Note,
  type RecordingFacts,
  type SongInfo,
  type SourceStatus,
  type TrackFacts,
} from './credits.js';
import { discogsInfo, discogsToken } from './discogs.js';
import { musicbrainzInfo } from './musicbrainz.js';
import { ytmAlbumFacts, ytmArtistBio, ytmDelivery } from './ytm-info.js';

const CACHE_FILE = 'song-info.json';
const CACHE_VERSION = 1;
/** Credits and recording dates do not change; keep them for a year. */
const TTL = 365 * 24 * 60 * 60 * 1000;
/** Cap on stored tracks, so the file stays a few megabytes at most. */
const MAX_ENTRIES = 2000;

interface CacheEntry {
  at: number;
  /** Overrides TTL: a partial answer is retried long before a complete one. */
  ttl?: number;
  info: SongInfo;
}

interface Resolution {
  at: number;
  track: TrackFacts;
}

interface CacheFile {
  version: number;
  entries: Record<string, CacheEntry>;
  /** Name lookups resolved to video ids, so a search is paid once. */
  resolve: Record<string, Resolution>;
}

export interface InfoQuery {
  videoId?: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: string;
}

export interface InfoOptions {
  /** Ignore a cached answer and ask every source again. */
  refresh?: boolean;
  /** Set false to skip a source entirely (the `--no-*` flags). */
  discogs?: boolean;
  musicbrainz?: boolean;
  /** Set false to leave the cache untouched (tests, one-off probes). */
  cache?: boolean;
  /** Answer from the cache only; never touch the network (offline mode). */
  cacheOnly?: boolean;
}

function cacheKey(track: TrackFacts): string {
  if (track.videoId) return `v:${track.videoId}`;
  return `q:${normName(track.title)}|${normName(track.artist)}`;
}

/** Key for a name lookup: "so what" + "miles davis" → one search, once. */
function resolutionKey(title: string, artist?: string): string {
  return `q:${normName(title)}|${normName(artist ?? '')}`;
}

function readCache(): CacheFile {
  const file = readJson<CacheFile>(CACHE_FILE, {
    version: CACHE_VERSION,
    entries: {},
    resolve: {},
  });
  if (file.version !== CACHE_VERSION) {
    return { version: CACHE_VERSION, entries: {}, resolve: {} };
  }
  return { version: CACHE_VERSION, entries: file.entries ?? {}, resolve: file.resolve ?? {} };
}

function writeCache(file: CacheFile): void {
  writeJson(CACHE_FILE, file);
}

function cachedInfo(key: string): SongInfo | undefined {
  const entry = readCache().entries[key];
  if (!entry || Date.now() - entry.at > (entry.ttl ?? TTL)) return undefined;
  return entry.info;
}

/** A name already resolved to a track, so a repeat lookup skips the search. */
/** Video ids that already have a live answer in the cache. */
export function cachedSongIds(): Set<string> {
  const file = readCache();
  const now = Date.now();
  const out = new Set<string>();
  for (const [key, entry] of Object.entries(file.entries)) {
    if (!key.startsWith('v:')) continue;
    if (now - entry.at > (entry.ttl ?? TTL)) continue;
    out.add(key.slice(2));
  }
  return out;
}

function cachedResolution(key: string): TrackFacts | undefined {
  const hit = readCache().resolve[key];
  if (!hit || Date.now() - hit.at > TTL) return undefined;
  return hit.track;
}

/** A source that errored (rather than being unconfigured) deserves a retry soon. */
function cacheTtl(info: SongInfo): number {
  const transient = info.sources.some(
    (source) => !source.ok && /^(musicbrainz|discogs)\b/.test(source.detail ?? ''),
  );
  return transient ? 60 * 60 * 1000 : TTL;
}

function storeInfo(key: string, info: SongInfo): void {
  const file = readCache();
  file.entries[key] = { at: Date.now(), ttl: cacheTtl(info), info };
  prune(file.entries);
  writeCache(file);
}

function storeResolution(key: string, track: TrackFacts): void {
  const file = readCache();
  file.resolve[key] = { at: Date.now(), track };
  prune(file.resolve);
  writeCache(file);
}

/** Drop the oldest entries once a store outgrows its cap. */
function prune(store: Record<string, { at: number }>): void {
  const all = Object.entries(store);
  if (all.length <= MAX_ENTRIES) return;
  all.sort((a, b) => a[1].at - b[1].at);
  for (const [key] of all.slice(0, all.length - MAX_ENTRIES)) delete store[key];
}

/** Turn whatever the caller knows into a track with an id when possible. */
export interface ResolveOptions {
  /** Ignore a cached name→track resolution and search again. */
  refresh?: boolean;
  /** Never touch the network; only a cached resolution may answer. */
  cacheOnly?: boolean;
}

export async function resolveTrack(
  query: InfoQuery,
  opts: ResolveOptions = {},
): Promise<TrackFacts> {
  if (query.videoId) {
    // A caller that already knows the title (the TUI always does) should not
    // pay for a lookup just to confirm it.
    if (query.title) {
      return {
        title: query.title,
        artist: query.artist ?? '',
        album: query.album,
        duration: query.duration,
        videoId: query.videoId,
      };
    }
    const known = await songById(query.videoId).catch(() => undefined);
    return {
      title: known?.title || query.title || query.videoId,
      artist: known?.artist || query.artist || '',
      album: known?.album || query.album,
      duration: known?.duration || query.duration,
      videoId: query.videoId,
    };
  }
  if (!query.title) throw new Error('nothing to look up: give a song name or a video id');

  // A name lookup is the one part of the pipeline that always needs YouTube:
  // remember which upload it picked so the next lookup starts at the cache.
  const alias = resolutionKey(query.title, query.artist);
  if (!opts.refresh) {
    const known = cachedResolution(alias);
    if (known) return known;
  }
  if (opts.cacheOnly) {
    throw new Error(`offline: "${query.title}" is not in the cache yet`);
  }

  const hits = await searchSongs(`${query.title} ${query.artist ?? ''}`.trim(), 8);
  if (!hits.length) throw new Error(`no match for "${query.title}"`);

  // The canonical album recurs across hits; one-off compilations and uploads
  // usually appear once, so a repeated album is a mild tie-breaker.
  const albumCounts = new Map<string, number>();
  for (const hit of hits) {
    if (hit.album) {
      const key = normName(hit.album);
      albumCounts.set(key, (albumCounts.get(key) ?? 0) + 1);
    }
  }

  let best = hits[0];
  let bestScore = -Infinity;
  for (const hit of hits) {
    const albumBoost = hit.album
      ? Math.min(3, albumCounts.get(normName(hit.album)) ?? 0) * 0.3
      : 0;
    const score =
      similarity(hit.title, query.title) * 2 +
      similarity(hit.artist, query.artist || hit.artist) +
      (hit.album ? 0.2 : 0) +
      albumBoost;
    if (score > bestScore) {
      bestScore = score;
      best = hit;
    }
  }
  const track: TrackFacts = {
    title: best.title,
    artist: best.artist || query.artist || '',
    album: best.album ?? query.album,
    duration: best.duration ?? query.duration,
    videoId: best.videoId,
  };
  storeResolution(alias, track);
  return track;
}

/** Earlier fields win; `sources` is a union so the JSON view can explain itself. */
function fillAlbum(base: AlbumFacts | undefined, extra: AlbumFacts | undefined): AlbumFacts | undefined {
  if (!extra) return base;
  if (!base) return { ...extra, sources: [...extra.sources] };
  return {
    title: base.title ?? extra.title,
    artist: base.artist ?? extra.artist,
    year: base.year ?? extra.year,
    label: base.label ?? extra.label,
    catalog: base.catalog ?? extra.catalog,
    releaseDate: base.releaseDate ?? extra.releaseDate,
    description: base.description ?? extra.description,
    sources: [...new Set([...(base.sources ?? []), ...(extra.sources ?? [])])],
  };
}

function listNames(names: string[]): string {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (unique.length <= 1) return unique[0] ?? '';
  if (unique.length === 2) return `${unique[0]} and ${unique[1]}`;
  return `${unique.slice(0, -1).join(', ')} and ${unique[unique.length - 1]}`;
}

/** Short facts a listener would repeat: writers, producers, dates, label. */
export function deriveFacts(
  album?: AlbumFacts,
  recording?: RecordingFacts,
  credits: Credit[] = [],
): string[] {
  const facts: string[] = [];
  const names = (role: string) => credits.filter((c) => c.role === role).map((c) => c.name);

  const writers = [...names('Composer'), ...names('Songwriter'), ...names('Lyricist')];
  if (writers.length) facts.push(`Written by ${listNames(writers)}`);

  const producers = names('Producer');
  if (producers.length) facts.push(`Produced by ${listNames(producers)}`);

  if (recording?.studio) facts.push(`Recorded at ${recording.studio}`);

  const recordedYear = recording?.date?.match(/\b(19|20)\d{2}\b/)?.[0];
  const releasedYear = album?.year;
  if (recordedYear && releasedYear && recordedYear !== releasedYear) {
    facts.push(`Recorded in ${recordedYear}, released in ${releasedYear}`);
  }

  if (album?.label) {
    facts.push(releasedYear ? `Released on ${album.label} in ${releasedYear}` : `Released on ${album.label}`);
  }
  return facts;
}

type Attempt<T> = { ok: true; value: T } | { ok: false; error: string };

async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Everything one track's sources can tell us, merged and cached. */
export async function songInfo(query: InfoQuery, opts: InfoOptions = {}): Promise<SongInfo> {
  const track = await resolveTrack(query, {
    refresh: opts.refresh,
    cacheOnly: opts.cacheOnly,
  });
  const key = cacheKey(track);
  const useCache = opts.cache !== false;

  if (useCache && !opts.refresh) {
    const hit = cachedInfo(key);
    if (hit) return hit;
  }
  if (opts.cacheOnly) {
    return {
      track,
      credits: [],
      notes: [],
      sources: [
        {
          name: 'youtube-music',
          ok: false,
          detail: 'offline and not cached yet',
        },
      ],
      fetchedAt: new Date().toISOString(),
    };
  }

  const sources: SourceStatus[] = [];
  const notes: Note[] = [];
  const creditGroups: Credit[][] = [];
  let album: AlbumFacts | undefined;
  let recording: RecordingFacts | undefined;

  // ---- Tier 0: YouTube Music -------------------------------------------------
  let links: SongLinks = {};
  let delivery: Awaited<ReturnType<typeof ytmDelivery>> = null;
  if (track.videoId) {
    [links, delivery] = await Promise.all([
      songLinks(track.videoId).catch(() => ({}) as SongLinks),
      ytmDelivery(track.videoId).catch(() => null),
    ]);
  }
  const [ytmAlbum, bio] = await Promise.all([
    links.albumId ? ytmAlbumFacts(links.albumId).catch(() => null) : Promise.resolve(null),
    links.artistId ? ytmArtistBio(links.artistId).catch(() => null) : Promise.resolve(null),
  ]);

  if (delivery) {
    creditGroups.push(delivery.credits);
    album = fillAlbum(album, {
      label: delivery.rightsLabel,
      releaseDate: delivery.releaseDate,
      sources: ['youtube-music'],
    });
  }
  const ytmBits = [
    delivery?.credits.length ? `${delivery.credits.length} delivery credits` : '',
    ytmAlbum?.description ? 'album blurb' : '',
    bio ? 'artist bio' : '',
  ].filter(Boolean);
  sources.push({
    name: 'youtube-music',
    ok: ytmBits.length > 0,
    detail: ytmBits.join(', ') || 'nothing beyond the title',
  });

  // ---- MusicBrainz and Discogs, in parallel ---------------------------------
  const wantsMb = opts.musicbrainz !== false;
  const wantsDiscogs = opts.discogs !== false;
  const token = discogsToken();

  const [mbAttempt, dgAttempt] = await Promise.all([
    wantsMb
      ? attempt(() => musicbrainzInfo(track))
      : Promise.resolve({ ok: true, value: null } as Attempt<Awaited<ReturnType<typeof musicbrainzInfo>>>),
    wantsDiscogs && token
      ? attempt(() => discogsInfo(track, album?.title ?? track.album))
      : Promise.resolve({ ok: true, value: null } as Attempt<Awaited<ReturnType<typeof discogsInfo>>>),
  ]);

  if (!wantsMb) {
    sources.push({ name: 'musicbrainz', ok: false, detail: 'disabled' });
  } else if (!mbAttempt.ok) {
    sources.push({ name: 'musicbrainz', ok: false, detail: mbAttempt.error });
  } else if (mbAttempt.value) {
    const mb = mbAttempt.value;
    creditGroups.push(mb.credits);
    album = fillAlbum(album, mb.album);
    if (mb.recording) {
      const merged: RecordingFacts = {
        ...(recording ?? { sources: [] }),
        ...mb.recording,
        sources: [...new Set([...(recording?.sources ?? []), ...mb.recording.sources])],
      };
      recording = merged;
    }
    sources.push({
      name: 'musicbrainz',
      ok: true,
      detail: `${mb.credits.length} credits${mb.recording?.date ? `, recorded ${mb.recording.date}` : ''}`,
    });
  } else {
    sources.push({ name: 'musicbrainz', ok: false, detail: 'no matching recording' });
  }

  if (!wantsDiscogs) {
    sources.push({ name: 'discogs', ok: false, detail: 'disabled' });
  } else if (!token) {
    sources.push({ name: 'discogs', ok: false, detail: 'set DISCOGS_TOKEN to enable' });
  } else if (!dgAttempt.ok) {
    sources.push({ name: 'discogs', ok: false, detail: dgAttempt.error });
  } else if (dgAttempt.value) {
    const dg = dgAttempt.value;
    creditGroups.push(dg.credits);
    notes.push(...dg.notes);
    // Discogs print data beats a streaming catalogue for label and catalogue
    // number, so it is applied last and fills only what is still missing…
    album = fillAlbum(album, dg.album);
    // …except the label, where the physical release is the better authority.
    if (album && dg.album.label) {
      album.label = dg.album.label;
      album.sources = [...new Set<AlbumFacts['sources'][number]>([...album.sources, 'discogs'])];
    }
    sources.push({
      name: 'discogs',
      ok: true,
      detail: `${dg.credits.length} credits${dg.releaseId ? `, release ${dg.releaseId}` : ''}`,
    });
  } else {
    sources.push({ name: 'discogs', ok: false, detail: 'no matching release' });
  }

  // YouTube Music's "album" is whatever upload the search landed on, often a
  // compilation. It never outranks a real release, and its blurb is only used
  // when it is describing the same album.
  if (ytmAlbum) {
    const sameAlbum =
      !album?.title || !ytmAlbum.title || similarity(ytmAlbum.title, album.title) >= 0.6;
    album = fillAlbum(album, {
      ...ytmAlbum,
      description: sameAlbum ? ytmAlbum.description : undefined,
    });
  }

  // ---- Prose and facts ------------------------------------------------------
  if (album?.description) {
    notes.push({ kind: 'blurb', source: 'youtube-music', text: album.description });
  }
  if (bio) notes.push({ kind: 'bio', source: 'youtube-music', text: bio });
  if (delivery?.copyright) {
    notes.push({ kind: 'liner', source: 'youtube-music', text: delivery.copyright });
  }

  const credits = mergeCredits(...creditGroups);
  for (const fact of deriveFacts(album, recording, credits)) {
    notes.push({ kind: 'fact', source: recording ? 'musicbrainz' : 'youtube-music', text: fact });
  }

  const info: SongInfo = {
    track,
    credits,
    notes,
    sources,
    fetchedAt: new Date().toISOString(),
  };
  if (album) info.album = album;
  if (recording) info.recording = recording;

  if (useCache) storeInfo(key, info);
  return info;
}
