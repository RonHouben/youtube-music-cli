/**
 * MusicBrainz: free, CC0, and the only source that carries instrument
 * attributes as structured data rather than free text.
 *
 * The API asks for one request per second and a descriptive User-Agent, so all
 * traffic goes through a single gate. Everything here degrades to `null` rather
 * than throwing at the caller's face.
 */
import { normaliseRole, similarity, type AlbumFacts, type Credit, type RecordingFacts, type TrackFacts } from './credits.js';

const USER_AGENT = 'ytm/1.6 (https://github.com/RonHouben/youtube-music-cli)';
const ROOT = 'https://musicbrainz.org/ws/2';

/** MusicBrainz' etiquette is one request per second per client. */
let gate: Promise<void> = Promise.resolve();
let lastAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pace(): Promise<void> {
  const previous = gate;
  let release: () => void = () => {};
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  const wait = 1100 - (Date.now() - lastAt);
  if (wait > 0) await sleep(wait);
  lastAt = Date.now();
  release();
}

async function mbGet<T>(path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await pace();
    const res = await fetch(`${ROOT}/${path}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(9000),
    });
    if (res.ok) return (await res.json()) as T;
    // MusicBrainz 503s under load; one polite retry usually gets through.
    if ((res.status === 503 || res.status === 429 || res.status >= 500) && attempt < 2) {
      await sleep(1500 + attempt * 1500);
      continue;
    }
    if (res.status === 503) throw new Error('musicbrainz busy (503)');
    if (res.status === 429) throw new Error('musicbrainz rate limited (429)');
    throw new Error(`musicbrainz ${res.status}`);
  }
}

export interface MbResult {
  mbid: string;
  url: string;
  credits: Credit[];
  album?: AlbumFacts;
  recording?: RecordingFacts;
}

interface MbArtistCredit {
  name?: string;
  artist?: { name?: string };
}

interface MbRelation {
  type?: string;
  attributes?: string[];
  begin?: string;
  end?: string;
  artist?: { name?: string };
  place?: { name?: string };
  work?: { title?: string };
}

interface MbTrack {
  number?: string;
  title?: string;
}

interface MbRelease {
  title?: string;
  date?: string;
  'label-info'?: { label?: { name?: string } }[];
  'release-group'?: { 'secondary-types'?: string[] };
  media?: { track?: MbTrack[] }[];
}

export interface MbRecording {
  id?: string;
  title?: string;
  length?: number;
  'first-release-date'?: string;
  'artist-credit'?: MbArtistCredit[];
  relations?: MbRelation[];
  releases?: MbRelease[];
}

export interface MbSearchResponse {
  recordings?: (MbRecording & { score?: number })[];
}

/** Escape a value for a Lucene query. */
function lucene(value: string): string {
  return value.replace(/([\\"])/g, '\\$1');
}

function artistOf(recording: MbRecording): string {
  return (recording['artist-credit'] ?? [])
    .map((c) => c.name ?? c.artist?.name ?? '')
    .filter(Boolean)
    .join(', ');
}

const RELATION_ROLES: Record<string, string> = {
  producer: 'Producer',
  'executive producer': 'Executive Producer',
  engineer: 'Engineer',
  'recording engineer': 'Engineer',
  mix: 'Mixing',
  'mix engineer': 'Mixing',
  mastering: 'Mastering',
  'mastering engineer': 'Mastering',
  arranger: 'Arranger',
  conductor: 'Conductor',
  vocal: 'Vocals',
  instrument: 'Performer',
  performer: 'Performer',
  remixer: 'Remixer',
};

/**
 * Turn a recording response into credits and facts. Pure so the shapes can be
 * tested against fixtures without the network.
 */
export function parseRecording(recording: MbRecording): MbResult {
  const credits: Credit[] = [];
  let recordingDate: string | undefined;
  let studio: string | undefined;

  for (const rel of recording.relations ?? []) {
    const type = (rel.type ?? '').toLowerCase();
    if (type === 'recorded at') {
      studio = rel.place?.name ?? studio;
      if (rel.begin) recordingDate = rel.begin;
      continue;
    }
    const name = rel.artist?.name;
    if (!name) continue;

    const attrs = (rel.attributes ?? []).filter(Boolean);
    let role: string;
    let detail: string | undefined;

    if (type === 'performer' || type === 'instrument') {
      const instrument = attrs.find((a) => !/^(solo|guest|additional|lead|featured)$/i.test(a));
      const normalised = normaliseRole(instrument ?? 'performer');
      role = normalised.role;
      detail = normalised.detail;
      if (attrs.some((a) => /^solo$/i.test(a))) detail = [detail, 'Solo'].filter(Boolean).join(' · ');
    } else if (type === 'vocal') {
      role = 'Vocals';
      if (attrs.some((a) => /solo/i.test(a))) detail = 'Solo';
    } else {
      const mapped = RELATION_ROLES[type];
      if (!mapped) continue;
      role = mapped;
      detail = attrs.length ? attrs.map((a) => a.charAt(0).toUpperCase() + a.slice(1)).join(' · ') : undefined;
    }

    credits.push({ role, name, detail, source: 'musicbrainz' });
  }

  // Prefer a real album over a compilation, then the earliest pressing.
  const isCompilation = (release: MbRelease) =>
    (release['release-group']?.['secondary-types'] ?? []).includes('Compilation');
  const releases = [...(recording.releases ?? [])].sort(
    (a, b) =>
      Number(isCompilation(a)) - Number(isCompilation(b)) ||
      (a.date ?? '9999').localeCompare(b.date ?? '9999'),
  );
  const first = releases[0];
  const album: AlbumFacts | undefined = first
    ? {
        title: first.title,
        year: first.date?.slice(0, 4),
        releaseDate: first.date,
        label: first['label-info']?.find((l) => l.label?.name)?.label?.name,
        sources: ['musicbrainz'],
      }
    : undefined;

  const result: MbResult = {
    mbid: recording.id ?? '',
    url: recording.id ? `https://musicbrainz.org/recording/${recording.id}` : '',
    credits,
  };
  if (album) result.album = album;
  const firstRelease = recording['first-release-date'];
  if (album && !album.releaseDate && firstRelease) {
    album.releaseDate = firstRelease;
    album.year = album.year ?? firstRelease.slice(0, 4);
  }
  // `first-release-date` is a release date, not a session date: only treat a
  // "recorded at" relationship's begin date as the recording date.
  if (recordingDate || studio) {
    result.recording = { sources: ['musicbrainz'] };
    if (recordingDate) result.recording.date = recordingDate;
    if (studio) result.recording.studio = studio;
  }
  return result;
}

function parseSeconds(value?: string): number | null {
  if (!value) return null;
  const parts = String(value).split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
}

/** Earliest year a recording is dated to, used to prefer the original pressing. */
function releaseYear(recording: MbRecording): number {
  const dates = [
    recording['first-release-date'],
    ...(recording.releases ?? []).map((release) => release.date),
  ].filter((date): date is string => Boolean(date));
  dates.sort();
  return Number((dates[0] ?? '').slice(0, 4)) || 9999;
}

/** Best match for the track, or null when nothing is close enough. */
export async function musicbrainzInfo(track: TrackFacts): Promise<MbResult | null> {
  const query = `recording:"${lucene(track.title)}" AND artist:"${lucene(track.artist)}"`;
  const search = await mbGet<MbSearchResponse>(
    `recording?query=${encodeURIComponent(query)}&fmt=json&limit=50`,
  );
  const candidates = search.recordings ?? [];
  if (!candidates.length) return null;

  const wantSeconds = parseSeconds(track.duration);
  let pool = candidates
    .map((candidate) => ({
      candidate,
      title: similarity(candidate.title ?? '', track.title),
      artist: similarity(artistOf(candidate), track.artist),
      delta:
        wantSeconds && candidate.length
          ? Math.abs(candidate.length / 1000 - wantSeconds)
          : null,
    }))
    .filter((entry) => entry.title >= 0.7 && entry.artist >= 0.5);
  if (!pool.length) return null;

  // MusicBrainz keeps a recording per release, so a standard like "So What" has
  // dozens of entries with the same title and artist. Narrow to the duration we
  // actually observed, then take the oldest: the original pressing rather than
  // a 2008 compilation that happens to share the audio.
  const tight = wantSeconds ? pool.filter((entry) => entry.delta !== null && entry.delta <= 6) : [];
  const unknownLength = pool.filter((entry) => entry.delta === null);
  const rest = pool.filter(
    (entry) => !tight.includes(entry) && !unknownLength.includes(entry),
  );
  const byYear = (a: (typeof pool)[number], b: (typeof pool)[number]) =>
    releaseYear(a.candidate) - releaseYear(b.candidate);
  // Oldest first: the original pressing is what "when was this recorded" and
  // "which album" are asking about, not the 2008 compilation that reuses it.
  // Recordings with no stated length come next: MusicBrainz sometimes omits it
  // on the very entry that carries the personnel.
  const ordered = [
    ...tight.sort(byYear),
    ...unknownLength.sort(byYear),
    ...rest.sort((a, b) => (a.delta ?? 0) - (b.delta ?? 0) || byYear(a, b)),
  ];

  // Try a handful of candidates and keep the first that actually carries
  // personnel. MusicBrainz has many bare duplicates per release, and a bare
  // match is worse than one with credits even if its date looks neater.
  let fallback: MbResult | null = null;
  for (const entry of ordered.slice(0, 4)) {
    if (!entry.candidate.id) continue;
    const full = await mbGet<MbRecording>(
      // `+` in a query string means a space, so sub-queries must be encoded.
      `recording/${entry.candidate.id}?inc=artist-rels%2Bplace-rels%2Breleases&fmt=json`,
    );
    const parsed = parseRecording(full);
    fallback ??= parsed;
    if (parsed.credits.length) return parsed;
  }
  return fallback;
}
