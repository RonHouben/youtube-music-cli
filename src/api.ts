import { Innertube, Log } from 'youtubei.js';
import YTMusic from 'ytmusic-api';
import { cookieHeader } from './chrome-cookies.js';

export interface AlbumRef {
  title: string;
  artist: string;
  year?: string;
  browseId: string;
}

export interface SongRef {
  title: string;
  artist: string;
  videoId: string;
  duration?: string;
  /** Album name when the catalog provides one alongside the song. */
  album?: string;
}

export interface PlaylistRef {
  title: string;
  playlistId: string;
  subtitle?: string;
}

let innertubePromise: Promise<Innertube> | null = null;
let scraperPromise: Promise<YTMusic> | null = null;
const playlistCache = new Map<string, string>();

async function innertube(): Promise<Innertube> {
  if (!innertubePromise) {
    // The parser warns — with a full stack, for every offending node — about
    // menus and shelves it cannot parse. That is library internals, and on the
    // TUI it paints over the player, so keep it quiet unless asked for.
    if (!process.env.YTM_DEBUG) Log.setLevel(Log.Level.NONE);
    innertubePromise = Innertube.create({ cookie: cookieHeader() });
  }
  return innertubePromise;
}

async function scraper(): Promise<YTMusic> {
  if (!scraperPromise) {
    scraperPromise = (async () => {
      const yt = new YTMusic();
      await yt.initialize();
      return yt;
    })();
  }
  return scraperPromise;
}

function flatten(node: any, out: any[] = []): any[] {
  if (!node) return out;
  if (Array.isArray(node)) {
    for (const n of node) flatten(n, out);
    return out;
  }
  if (typeof node !== 'object') return out;
  if (node.item_type) {
    out.push(node);
    return out;
  }
  if (node.items) flatten(node.items, out);
  if (node.contents) flatten(node.contents, out);
  return out;
}

function splitSubtitle(subtitle: string): { artist: string; year?: string } {
  const parts = (subtitle ?? '')
    .split('•')
    .map((s) => s.trim())
    .filter(Boolean);
  const year = parts.find((p) => /^\d{4}$/.test(p));
  const artist = parts.find((p) => p !== 'Album' && p !== 'EP' && p !== year);
  return { artist: artist ?? '', year };
}

export async function libraryAlbums(): Promise<AlbumRef[]> {
  const yt = await innertube();
  let lib: any = await yt.music.getLibrary();
  lib = await lib.applyFilter('Albums');
  const out: AlbumRef[] = [];
  const collect = (contents: any) => {
    for (const it of flatten(contents)) {
      if (it.item_type !== 'album') continue;
      const { artist, year } = splitSubtitle(it.subtitle?.toString?.() ?? '');
      out.push({
        title: it.title?.toString?.() ?? '',
        artist,
        year,
        browseId: it.id,
      });
    }
  };
  collect(lib.contents);
  while (lib.has_continuation) {
    lib = await lib.getContinuation();
    collect(lib.contents);
  }
  const seen = new Set<string>();
  return out.filter((a) => {
    const k = a.browseId || a.title;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export async function findLibraryAlbum(query: string): Promise<AlbumRef | undefined> {
  const albums = await libraryAlbums();
  const n = query.trim().toLowerCase();
  return (
    albums.find((a) => a.title.toLowerCase() === n) ??
    albums.find((a) => `${a.title} ${a.artist}`.toLowerCase() === n) ??
    albums.find((a) => a.title.toLowerCase().includes(n)) ??
    albums.find((a) => `${a.title} ${a.artist}`.toLowerCase().includes(n))
  );
}

export async function albumPlaylistId(browseId: string): Promise<string | undefined> {
  if (playlistCache.has(browseId)) return playlistCache.get(browseId);
  const yt = await innertube();
  const album: any = await yt.music.getAlbum(browseId);
  const json = JSON.stringify(album.page ?? album);
  const match = json.match(/OLAK5uy_[A-Za-z0-9_-]+/);
  if (match) playlistCache.set(browseId, match[0]);
  return match?.[0];
}

export async function searchSongs(query: string, limit = 10): Promise<SongRef[]> {
  const yt = await scraper();
  const songs: any[] = await yt.searchSongs(query);
  return songs.slice(0, limit).map((s) => ({
    title: s.name ?? '',
    artist: s.artist?.name ?? '',
    videoId: s.videoId,
    duration: s.duration ? String(s.duration) : undefined,
    album: s.album?.name ?? undefined,
  }));
}

export async function searchAlbums(query: string, limit = 10): Promise<AlbumRef[]> {
  const yt = await scraper();
  const albums: any[] = await yt.searchAlbums(query);
  return albums.slice(0, limit).map((a) => ({
    title: a.name ?? '',
    artist: a.artist?.name ?? '',
    year: a.year ? String(a.year) : undefined,
    browseId: a.albumId,
  }));
}

export async function searchPlaylists(query: string, limit = 10): Promise<PlaylistRef[]> {
  const yt = await scraper();
  const playlists: any[] = await yt.searchPlaylists(query);
  return playlists.slice(0, limit).map((p) => ({
    title: p.name ?? '',
    playlistId: String(p.playlistId ?? '').replace(/^VL/, ''),
    subtitle: p.artist?.name ?? undefined,
  }));
}

export interface AlbumDetails extends AlbumRef {
  playlistId?: string;
  tracks: SongRef[];
}

export async function albumDetails(browseId: string): Promise<AlbumDetails> {
  const yt = await scraper();
  const album: any = await yt.getAlbum(browseId);
  return {
    title: album.name ?? '',
    artist: album.artist?.name ?? '',
    year: album.year ? String(album.year) : undefined,
    browseId,
    playlistId: album.playlistId ? String(album.playlistId) : undefined,
    tracks: (album.songs ?? []).map((s: any) => ({
      title: s.name ?? '',
      artist: (s.artist?.name ?? album.artist?.name) ?? '',
      videoId: s.videoId,
      duration: s.duration ? String(s.duration) : undefined,
    })),
  };
}

/** The shared innertube client, for modules that build on raw browse responses. */
export async function innertubeClient(): Promise<Innertube> {
  return innertube();
}

export interface SongLinks {
  albumId?: string;
  album?: string;
  artistId?: string;
}

/** Album and artist ids behind a song, when the catalogue links them. */
export async function songLinks(videoId: string): Promise<SongLinks> {
  const yt = await scraper();
  try {
    const song: any = await yt.getSong(videoId);
    return {
      albumId: song?.album?.albumId ?? undefined,
      album: song?.album?.name ?? undefined,
      artistId: song?.artist?.artistId ?? undefined,
    };
  } catch {
    return {};
  }
}

export async function songById(videoId: string): Promise<SongRef | undefined> {
  const yt = await scraper();
  try {
    const s: any = await yt.getSong(videoId);
    if (!s?.name) return undefined;
    return {
      title: s.name,
      artist: s.artist?.name ?? '',
      videoId,
      duration: s.duration ? String(s.duration) : undefined,
    };
  } catch {
    return undefined;
  }
}

export async function albumTracks(albumId: string): Promise<SongRef[]> {
  return (await albumDetails(albumId)).tracks;
}

export async function libraryPlaylists(): Promise<PlaylistRef[]> {
  const yt = await innertube();
  let lib: any = await yt.music.getLibrary();
  lib = await lib.applyFilter('Playlists');
  const out: PlaylistRef[] = [];
  const collect = (contents: any) => {
    for (const it of flatten(contents)) {
      if (it.item_type !== 'playlist' && it.item_type !== 'album') continue;
      let id = String(it.id ?? '');
      if (id.startsWith('VL')) id = id.slice(2);
      if (!id) continue;
      out.push({
        title: it.title?.toString?.() ?? '',
        playlistId: id,
        subtitle: it.subtitle?.toString?.(),
      });
    }
  };
  collect(lib.contents);
  while (lib.has_continuation) {
    lib = await lib.getContinuation();
    collect(lib.contents);
  }
  return out;
}

export interface PlaylistDetails extends PlaylistRef {
  /** Total track count from the playlist page, when it reports one. */
  count?: number;
  /** Human-readable total runtime from the page, like "1 hour, 16 minutes". */
  runtime?: string;
  tracks: SongRef[];
}

/** One row of an innertube playlist page. */
function playlistTrack(item: any): SongRef | null {
  if (!item?.id) return null;
  const title = typeof item.title === 'string' ? item.title : item.title?.toString?.() ?? '';
  return {
    title,
    artist: item.artists?.[0]?.name ?? item.authors?.[0]?.name ?? '',
    videoId: item.id,
    duration: item.duration?.seconds
      ? String(item.duration.seconds)
      : item.duration?.text ?? undefined,
  };
}

export async function playlistDetails(playlistId: string): Promise<PlaylistDetails> {
  const yt = await innertube();
  let pl: any = await yt.music.getPlaylist(playlistId);
  const header = pl.header;
  // The header reads like "13 views • 10 tracks • 1 hour, 16 minutes".
  const facts: string[] = (header?.second_subtitle?.toString?.() ?? '')
    .split('•')
    .map((part: string) => part.trim())
    .filter(Boolean);

  const tracks: SongRef[] = [];
  const collect = (items: any[]) => {
    for (const item of items ?? []) {
      const track = playlistTrack(item);
      if (track) tracks.push(track);
    }
  };
  collect(pl.items);
  for (let page = 0; pl.has_continuation && page < 100; page++) {
    pl = await pl.getContinuation();
    collect(pl.items);
  }

  const strapline = header?.strapline_text_one?.toString?.();
  return {
    title: header?.title?.toString?.() ?? '',
    playlistId,
    subtitle: strapline && !/^n\/a$/i.test(strapline) ? strapline : undefined,
    count:
      Number(facts.find((part) => /\btracks?\b/i.test(part))?.replace(/\D/g, '')) ||
      tracks.length ||
      undefined,
    runtime: facts.find((part) => /\b(hour|minute|second)s?\b/i.test(part)),
    tracks,
  };
}

/** Every track in a playlist, following its continuation pages. */
export async function playlistTracks(playlistId: string): Promise<SongRef[]> {
  return (await playlistDetails(playlistId)).tracks;
}

/**
 * Name the album behind an album playlist id (OLAK5uy_…). Downloaded albums
 * that are not in the library carry no title in the downloads view; their
 * playlist rows still link back to the album page and artist.
 */
export async function albumByPlaylistId(playlistId: string): Promise<AlbumRef | undefined> {
  try {
    const yt = await innertube();
    const pl: any = await yt.music.getPlaylist(playlistId);
    const rows = pl?.contents ?? pl?.items ?? [];
    for (const row of rows) {
      let title = '';
      let artist = '';
      let browseId = '';
      for (const col of row?.flex_columns ?? []) {
        const text = col?.title?.text ?? col?.title?.toString?.() ?? '';
        for (const run of col?.title?.runs ?? []) {
          const page = run?.endpoint?.payload?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
          const id = run?.endpoint?.payload?.browseId;
          if (page === 'MUSIC_PAGE_TYPE_ALBUM' && text) {
            title = text;
            browseId = id ?? '';
          } else if (page === 'MUSIC_PAGE_TYPE_ARTIST' && text && !artist) {
            artist = text;
          }
        }
      }
      if (title && browseId) return { title, artist, browseId };
    }
  } catch {
    /* fall back to the id-only download entry */
  }
  return undefined;
}

export async function findPlaylist(query: string): Promise<PlaylistRef | undefined> {
  const playlists = await libraryPlaylists();
  const n = query.trim().toLowerCase();
  return (
    playlists.find((p) => p.title.toLowerCase() === n) ??
    playlists.find((p) => p.title.toLowerCase().includes(n))
  );
}

export async function accountName(): Promise<string> {
  const yt = await innertube();
  try {
    const info: any = await yt.account.getInfo();
    return info?.contents?.[0]?.account_name?.toString?.() ?? 'signed in';
  } catch {
    return 'signed in';
  }
}
