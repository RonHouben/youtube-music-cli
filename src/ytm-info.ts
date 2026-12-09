/**
 * Tier 0: what YouTube Music itself already knows.
 *
 * The album page carries an editorial blurb, the artist page a biography, and
 * an Art Track's description carries the label's delivery metadata (℗ line,
 * release date, and whatever credits the label supplied). All of it is already
 * in responses the CLI requests elsewhere, so this tier costs no extra keys.
 */
import { innertubeClient, songLinks, type SongLinks } from './api.js';
import { parseArtTrackDescription, type AlbumFacts, type DeliveryFacts } from './credits.js';

/** A youtubei.js `Text` node, or a plain string, as a string. */
function text(node: any): string | undefined {
  if (!node) return undefined;
  if (typeof node === 'string') return node.trim() || undefined;
  const value = typeof node.toString === 'function' ? node.toString() : String(node);
  const trimmed = value.trim();
  return trimmed && trimmed !== '[object Object]' ? trimmed : undefined;
}

/** First description found in a page subtree; artist pages bury it in sections. */
function findDescription(node: any, depth = 0): string | undefined {
  if (!node || depth > 6) return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findDescription(child, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof node !== 'object') return undefined;
  if (node.description) {
    const value = text(node.description);
    if (value && value.length > 40) return value;
  }
  for (const key of ['header', 'sections', 'items', 'contents']) {
    const found = findDescription(node[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/**
 * Album facts from the album page, including the blurb. Returns null when the
 * page cannot be read, so the caller can fall through to another source.
 */
export async function ytmAlbumFacts(browseId: string): Promise<AlbumFacts | null> {
  try {
    const yt = await innertubeClient();
    const album: any = await yt.music.getAlbum(browseId);
    const header: any = album?.header;
    const subtitle = text(header?.subtitle);
    const year =
      text(header?.year) ??
      (text(header?.second_subtitle)?.match(/\b(19|20)\d{2}\b/)?.[0] ?? undefined);
    const facts: AlbumFacts = {
      title: text(header?.title),
      artist: subtitle?.split('•')[0]?.trim(),
      year,
      description: text(header?.description),
      sources: ['youtube-music'],
    };
    return facts.title || facts.description ? facts : null;
  } catch {
    return null;
  }
}

/** The About blurb runs to a full Wikipedia article; keep the opening only. */
function trimBio(text: string): string {
  const body = text
    .split(/\n\s*From Wikipedia\b/i)[0]
    .replace(/[ \t]+/g, ' ')
    .trim();
  const limit = 700;
  if (body.length <= limit) return body;
  const cut = body.slice(0, limit);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('.\n'));
  return `${(stop > 250 ? cut.slice(0, stop + 1) : cut).trimEnd()}…`;
}

/** The artist page's About blurb, when it has one. */
export async function ytmArtistBio(artistId: string): Promise<string | null> {
  try {
    const yt = await innertubeClient();
    const artist: any = await yt.music.getArtist(artistId);
    const bio = text(artist?.header?.description) ?? findDescription(artist?.sections);
    return bio ? trimBio(bio) : null;
  } catch {
    return null;
  }
}

export interface YtmDelivery extends DeliveryFacts {
  /** The raw description, kept for the JSON view. */
  description: string;
}

/**
 * The Art Track description: the label's delivery metadata. This is the only
 * place in the YouTube catalogue where a composer or producer is named.
 */
export async function ytmDelivery(videoId: string): Promise<YtmDelivery | null> {
  try {
    const yt = await innertubeClient();
    const info: any = await yt.getInfo(videoId);
    const description =
      text(info?.secondary_info?.description) ?? text(info?.basic_info?.description);
    if (!description) return null;
    return { ...parseArtTrackDescription(description), description };
  } catch {
    return null;
  }
}

export { songLinks, type SongLinks };
