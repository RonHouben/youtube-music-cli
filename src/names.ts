/**
 * Resolve downloaded video/playlist ids to titles.
 *
 * The app's downloads views can name rows, but rendering a thousand-row view
 * blocks the headless renderer. The public API has the same data: library
 * albums give their playlist id and every track, and anything left over can be
 * looked up by video id. Results are cached, so the first run pays the API cost
 * and later runs only fetch albums added to the library since.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { albumByPlaylistId, albumDetails, libraryAlbums, songById } from './api.js';
import { cacheDir } from './platform.js';

export interface Name {
  title: string;
  artist?: string;
}

export interface Names {
  albums: Map<string, Name>;
  tracks: Map<string, Name>;
}

interface Cache {
  version: 1;
  albums: Record<string, Name>;
  tracks: Record<string, Name>;
  /** Library album browse ids already fetched into this cache. */
  library: string[];
}

const CACHE_VERSION = 1;

function cachePath(): string {
  return join(cacheDir(), 'offline-names.json');
}

function emptyCache(): Cache {
  return { version: CACHE_VERSION, albums: {}, tracks: {}, library: [] };
}

function readCache(path = cachePath()): Cache {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as Cache;
    if (data?.version !== CACHE_VERSION) return emptyCache();
    return {
      version: CACHE_VERSION,
      albums: data.albums ?? {},
      tracks: data.tracks ?? {},
      library: data.library ?? [],
    };
  } catch {
    return emptyCache();
  }
}

function writeCache(cache: Cache, path = cachePath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(cache));
    renameSync(tmp, path);
  } catch {
    /* a cache we cannot write is not fatal */
  }
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.max(1, size) }, async () => {
      for (;;) {
        const item = queue.shift();
        if (item === undefined) return;
        await fn(item);
      }
    }),
  );
}

/**
 * Name the given downloaded album/playlist ids and track ids. Never throws:
 * whatever cannot be resolved keeps its id-only entry.
 */
export async function resolveNames(
  albumIds: string[],
  trackIds: string[],
): Promise<Names> {
  const cache = readCache();
  const albums = new Map<string, Name>(Object.entries(cache.albums));
  const tracks = new Map<string, Name>(Object.entries(cache.tracks));
  const known = new Set(cache.library);

  try {
    const library = await libraryAlbums();
    await pool(
      library.filter((a) => a.browseId && !known.has(a.browseId)),
      4,
      async (a) => {
        try {
          const details = await albumDetails(a.browseId);
          if (details.playlistId) {
            albums.set(details.playlistId, {
              title: details.title,
              artist: details.artist || undefined,
            });
          }
          for (const track of details.tracks) {
            if (track.videoId && track.title) {
              tracks.set(track.videoId, {
                title: track.title,
                artist: track.artist || undefined,
              });
            }
          }
          known.add(a.browseId);
        } catch {
          /* try this album again on the next run */
        }
      },
    );
  } catch {
    /* no API/library right now: use what the cache already knows */
  }

  // Downloaded albums outside the library are not named in the downloads
  // view; their playlist rows still identify the album page.
  await pool(
    albumIds.filter((id) => !albums.has(id)),
    4,
    async (id) => {
      const album = await albumByPlaylistId(id);
      if (album?.title) {
        albums.set(id, { title: album.title, artist: album.artist || undefined });
      }
    },
  );

  // Anything not in a library album (singles, playlists) is looked up directly.
  await pool(
    trackIds.filter((id) => !tracks.has(id)),
    6,
    async (id) => {
      const song = await songById(id);
      if (song?.title) {
        tracks.set(id, { title: song.title, artist: song.artist || undefined });
      }
    },
  );

  cache.albums = Object.fromEntries(albums);
  cache.tracks = Object.fromEntries(tracks);
  cache.library = [...known];
  writeCache(cache);

  return { albums, tracks };
}
