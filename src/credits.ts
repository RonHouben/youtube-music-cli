/**
 * The credit model shared by every info source, and the text rules that turn
 * YouTube's delivery metadata and Discogs' free-form roles into one shape.
 *
 * Sources disagree about spelling ("Alto Saxophone" / "Saxophone [Alto]") and
 * about granularity ("Guitar" vs "Rhythm Guitar"), so everything funnels
 * through `normaliseRole` before it reaches the screen.
 */

export type CreditSource = 'youtube-music' | 'musicbrainz' | 'discogs';

export interface Credit {
  /** Canonical instrument or role, e.g. "Trumpet", "Producer", "Composer". */
  role: string;
  /** Person or entity credited. */
  name: string;
  /** Qualifier the source attached, e.g. "Solo", "Rhythm", "Tenor". */
  detail?: string;
  source: CreditSource;
}

export interface Note {
  kind: 'blurb' | 'bio' | 'liner' | 'fact';
  source: CreditSource;
  text: string;
}

export interface AlbumFacts {
  title?: string;
  artist?: string;
  year?: string;
  label?: string;
  catalog?: string;
  releaseDate?: string;
  /** Prose blurb from the album page, when the catalogue carries one. */
  description?: string;
  sources: CreditSource[];
}

export interface RecordingFacts {
  /** ISO-ish date ("1959-03-02") or a year when that is all we have. */
  date?: string;
  /** Studio or venue, when a source names one. */
  studio?: string;
  sources: CreditSource[];
}

export interface TrackFacts {
  title: string;
  artist: string;
  album?: string;
  duration?: string;
  videoId?: string;
}

export interface SourceStatus {
  name: CreditSource;
  ok: boolean;
  /** Why it was skipped or what it contributed, for the JSON view. */
  detail?: string;
}

export interface SongInfo {
  track: TrackFacts;
  album?: AlbumFacts;
  recording?: RecordingFacts;
  credits: Credit[];
  notes: Note[];
  sources: SourceStatus[];
  fetchedAt: string;
}

/** Lower-case, accent-free, punctuation-free form used for matching. */
export function normName(value: string): string {
  return (value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function words(value: string): Set<string> {
  const stop = new Set(['the', 'and', 'a', 'of', 'de', 'del', 'los', 'las', 'le', 'la', 'les']);
  return new Set(
    (value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .split(' ')
      .filter((w) => w && !stop.has(w)),
  );
}

/**
 * How alike two artist/title strings are, 0–1. Exact after normalisation is 1;
 * a clean substring match scores high; otherwise token overlap (Jaccard).
 */
export function similarity(a: string, b: string): number {
  const na = normName(a);
  const nb = normName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const A = words(a);
  const B = words(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  return shared / (A.size + B.size - shared);
}

interface RoleRule {
  re: RegExp;
  role: string;
  /** Qualifier taken from a capture group, when the rule has one. */
  detail?: (m: RegExpMatchArray) => string | undefined;
}

/** Detail words that add nothing to the role they qualify. */
const GENERIC_DETAIL = new Set(['set', 'kit']);

/** True when `detail` only restates `role`, e.g. role "Drums", detail "Drum Set". */
function redundantDetail(role: string, detail: string): boolean {
  const stems = new Set([...words(role)].map((word) => word.slice(0, 4)));
  const leftover = [...words(detail)].filter((word) => !stems.has(word.slice(0, 4)));
  return leftover.length === 0 || leftover.every((word) => GENERIC_DETAIL.has(word));
}

const title = (s: string) =>
  s
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');

// Order matters: longer and more specific instruments come first so that
// "bass clarinet" never collapses into "clarinet".
const RULES: RoleRule[] = [
  // Writing and production.
  { re: /\bexecutive producer\b/, role: 'Executive Producer' },
  { re: /\bco[- ]?producer\b/, role: 'Co-Producer' },
  { re: /\bproduc(er|ed by|tion)\b/, role: 'Producer' },
  { re: /\b(mixing|mixed by|mix engineer|mix)\b/, role: 'Mixing' },
  { re: /\b(mastering|mastered by)\b/, role: 'Mastering' },
  { re: /\b(recording engineer|engineer(ed by)?)\b/, role: 'Engineer' },
  { re: /\b(remix(er|ed by)?)\b/, role: 'Remixer' },
  { re: /\ba&r\b/, role: 'A&R' },
  { re: /\b(liner notes|sleeve notes)\b/, role: 'Liner Notes' },
  { re: /\b(artwork|cover art|cover design|illustration|design)\b/, role: 'Artwork' },
  { re: /\b(photography|photographer)\b/, role: 'Photography' },
  { re: /\b(lyricist|lyrics by|words by)\b/, role: 'Lyricist' },
  { re: /\b(songwriter|songwriting|written by|writer)\b/, role: 'Songwriter' },
  { re: /\b(composer|composed by|music by)\b/, role: 'Composer' },
  { re: /\b(arranger|arrangements?|arranged by)\b/, role: 'Arranger' },
  { re: /\bconductor\b/, role: 'Conductor' },
  { re: /\bprogramm(er|ing)\b/, role: 'Programming' },

  // Voice.
  { re: /\b(lead vocals?|lead voice)\b/, role: 'Vocals', detail: () => 'Lead' },
  { re: /\b(backing vocals?|background vocals?|harmony vocals?)\b/, role: 'Vocals', detail: () => 'Backing' },
  { re: /\b(choir|chorus)\b/, role: 'Choir' },
  { re: /\b(vocals?|voice|vocalist)\b/, role: 'Vocals' },

  // Reeds and brass.
  { re: /\b(bass clarinet)\b/, role: 'Clarinet', detail: () => 'Bass' },
  { re: /\bclarinet\b/, role: 'Clarinet' },
  { re: /\b(soprano|alto|tenor|baritone)\s+sax(ophone)?s?\b/, role: 'Saxophone', detail: (m) => title(m[1]) },
  { re: /\bsax(ophone)?s?\b/, role: 'Saxophone' },
  { re: /\bbass trombone\b/, role: 'Trombone', detail: () => 'Bass' },
  { re: /\btrombone\b/, role: 'Trombone' },
  { re: /\bflugelhorn\b/, role: 'Flugelhorn' },
  { re: /\bcornet\b/, role: 'Cornet' },
  { re: /\btrumpet\b/, role: 'Trumpet' },
  { re: /\b(tuba|euphonium)\b/, role: 'Tuba' },
  { re: /\b(bassoon|oboe|english horn)\b/, role: 'Woodwinds', detail: (m) => title(m[1]) },

  // Keys.
  { re: /\b(electric piano|fender rhodes|rhodes|wurlitzer)\b/, role: 'Electric Piano' },
  { re: /\b(piano|pianist)\b/, role: 'Piano' },
  { re: /\b(hammond organ|organ|organist)\b/, role: 'Organ' },
  { re: /\b(synthesi[sz]er|synth|keyboards?)\b/, role: 'Keyboards' },

  // Strings.
  { re: /\b(double bass|upright bass|acoustic bass|contrabass|string bass)\b/, role: 'Double Bass' },
  { re: /\b(bass guitar|electric bass|bass)\b/, role: 'Bass' },
  { re: /\b(acoustic guitar)\b/, role: 'Guitar', detail: () => 'Acoustic' },
  { re: /\b(electric guitar)\b/, role: 'Guitar', detail: () => 'Electric' },
  { re: /\b(guitar|guitarist)\b/, role: 'Guitar' },
  { re: /\b(cello|cellist)\b/, role: 'Cello' },
  { re: /\b(viola|violinist?|violin)\b/, role: 'Violin' },
  { re: /\b(strings|string section)\b/, role: 'Strings' },
  { re: /\bharp\b/, role: 'Harp' },
  { re: /\b(banjo|mandolin|ukulele)\b/, role: 'Strings', detail: (m) => title(m[1]) },

  // Rhythm.
  { re: /\b(drum set|drum kit|drummer|drums)\b/, role: 'Drums' },
  { re: /\b(percussion(ist)?|congas|bongos|timbales)\b/, role: 'Percussion', detail: (m) => (m[1] && !/^percussion/i.test(m[1]) ? title(m[1]) : undefined) },
  { re: /\b(vibraphone|vibes|vibraharp)\b/, role: 'Vibraphone' },
  { re: /\b(marimba|xylophone)\b/, role: 'Marimba' },
  { re: /\bharmonica\b/, role: 'Harmonica' },
  { re: /\baccordion\b/, role: 'Accordion' },

  // Catch-all last.
  { re: /\b(performer|performed by|musician|instruments?)\b/, role: 'Performer' },
];

export interface NormalisedRole {
  role: string;
  detail?: string;
  /** False when no rule matched and the text was kept as-is. */
  known: boolean;
}

/**
 * Reduce a source's role text to a canonical role plus an optional qualifier.
 * "Alto Saxophone" → { role: "Saxophone", detail: "Alto" }; unknown text is
 * title-cased and kept verbatim so nothing is silently lost.
 */
export function normaliseRole(raw: string): NormalisedRole {
  const original = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!original) return { role: 'Performer', known: false };

  // Discogs writes a bracketed qualifier: "Guitar [Rhythm Guitar]".
  let text = original.replace(/[[(]([^\])]+)[\])]/g, ' ');
  const bracketed = original.match(/[[(]([^\])]+)[\])]/);
  text = text
    .replace(/\b(solo(ist)?|featured|guest)\b/gi, (m) => m)
    .replace(/[,;]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const lower = text.toLowerCase();

  for (const rule of RULES) {
    const m = lower.match(rule.re);
    if (!m) continue;
    let detail = rule.detail?.(m) ?? (bracketed ? title(bracketed[1].trim()) : undefined);
    // "Drums [Drum Set]" and "Bass [Bass]" say the same thing twice, while
    // "Guitar [Rhythm Guitar]" adds something.
    if (detail && redundantDetail(rule.role, detail)) detail = undefined;
    // Keep "solo"/"soloist" when the source said so and the rule has no detail.
    const solo = /\bsolo(ist)?\b/i.test(original);
    return {
      role: rule.role,
      detail: detail ?? (solo ? 'Solo' : undefined),
      known: true,
    };
  }

  const detail = bracketed ? title(bracketed[1].trim()) : undefined;
  return { role: title(text || original), detail, known: false };
}

/** Display order: instruments, then voice, then writing/production, then the rest. */
const ROLE_ORDER = [
  'Vocals', 'Choir', 'Trumpet', 'Cornet', 'Flugelhorn', 'Trombone', 'Saxophone', 'Clarinet',
  'Woodwinds', 'Flute', 'Harmonica', 'Piano', 'Electric Piano', 'Organ', 'Keyboards', 'Guitar',
  'Bass', 'Double Bass', 'Strings', 'Violin', 'Cello', 'Harp', 'Accordion', 'Drums', 'Percussion',
  'Vibraphone', 'Marimba', 'Conductor', 'Arranger', 'Composer', 'Lyricist', 'Songwriter',
  'Producer', 'Co-Producer', 'Executive Producer', 'Engineer', 'Mixing', 'Mastering', 'Remixer',
  'Programming', 'Artwork', 'Photography', 'Liner Notes', 'A&R', 'Performer',
];

function roleRank(role: string): number {
  const at = ROLE_ORDER.indexOf(role);
  return at === -1 ? ROLE_ORDER.length : at;
}

/** Group by role in display order, then alphabetically by name within a role. */
export function sortCredits(credits: Credit[]): Credit[] {
  return [...credits].sort(
    (a, b) =>
      roleRank(a.role) - roleRank(b.role) ||
      a.role.localeCompare(b.role) ||
      a.name.localeCompare(b.name) ||
      (a.detail ?? '').localeCompare(b.detail ?? ''),
  );
}

/** Same-role credits folded together: "Trumpet — Miles Davis, Dizzy Gillespie". */
export interface CreditGroup {
  role: string;
  detail?: string;
  names: string[];
}

export function groupCredits(credits: Credit[]): CreditGroup[] {
  const groups = new Map<string, CreditGroup>();
  for (const credit of sortCredits(credits)) {
    const key = credit.detail ? `${credit.role}|${credit.detail}` : credit.role;
    const group = groups.get(key) ?? { role: credit.role, detail: credit.detail, names: [] };
    if (!group.names.includes(credit.name)) group.names.push(credit.name);
    groups.set(key, group);
  }
  return [...groups.values()];
}

const PRIORITY: Record<CreditSource, number> = {
  discogs: 3,
  musicbrainz: 2,
  'youtube-music': 1,
};

/**
 * Fold credits from several sources into one list. The same person in the same
 * role appears once; a higher-priority source wins, but a missing qualifier is
 * filled in from whichever source has one.
 */
export function mergeCredits(...groups: Credit[][]): Credit[] {
  const byKey = new Map<string, Credit>();
  for (const credit of groups.flat()) {
    const name = credit.name.trim();
    if (!name) continue;
    const key = `${normName(credit.role)}|${normName(name)}`;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, { ...credit, name });
      continue;
    }
    if (PRIORITY[credit.source] > PRIORITY[prev.source]) {
      byKey.set(key, { ...credit, name, detail: credit.detail ?? prev.detail });
    } else if (!prev.detail && credit.detail) {
      prev.detail = credit.detail;
    }
  }
  return sortCredits([...byKey.values()]);
}

export interface DeliveryFacts {
  /** The "Provided to YouTube by …" line: the distributor that supplied audio. */
  label?: string;
  /** A real label prised out of the ℗ line, e.g. "Columbia Records". */
  rightsLabel?: string;
  releaseDate?: string;
  /** The "℗ …" line, kept whole because it often carries the original year. */
  copyright?: string;
  credits: Credit[];
}

/** Pull the label out of a rights line: "… reserved by Columbia Records." */
export function labelFromCopyright(copyright: string | undefined): string | undefined {
  if (!copyright) return undefined;
  const reserved = copyright.match(/rights reserved by\s+(.+?)(?:\.|,\s|\s*$)/i)?.[1];
  if (reserved) return reserved.trim();
  const afterYear = copyright.match(/\b(?:19|20)\d{2}\b[.:\s-]*(.+?)(?:\.|$)/)?.[1];
  return afterYear?.trim() || undefined;
}

function splitNames(value: string): string[] {
  return value
    .split(/\s*[,;]\s*/)
    .map((s) => s.replace(/^and\s+/i, '').trim())
    .filter(Boolean);
}

/**
 * Parse the description of a YouTube "Art Track": the label's delivery
 * metadata rendered as plain text. Tolerant of the several shapes labels use.
 */
export function parseArtTrackDescription(
  text: string,
  source: CreditSource = 'youtube-music',
): DeliveryFacts {
  const out: DeliveryFacts = { credits: [] };
  for (const raw of (text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^auto-generated by youtube\.?$/i.test(line)) break;

    let m = line.match(/^provided to youtube by\s+(.+?)\.?$/i);
    if (m) {
      out.label = m[1].replace(/\.$/, '').trim();
      continue;
    }
    m = line.match(/^(?:℗|\(p\))\s*(.+)$/i);
    if (m) {
      out.copyright = m[1].trim();
      out.rightsLabel = labelFromCopyright(out.copyright);
      const year = out.copyright.match(/\b(19|20)\d{2}\b/);
      if (year && !out.releaseDate) out.releaseDate = year[0];
      continue;
    }
    m = line.match(/^(?:released on|release date)\s*:?\s*(.+)$/i);
    if (m) {
      out.releaseDate = m[1].trim();
      continue;
    }
    m = line.match(/^([A-Za-z][A-Za-z0-9 &'’./-]{0,34}):\s*(.+)$/);
    if (!m) continue;
    const roleText = m[1].trim();
    const normalised = normaliseRole(roleText);
    // Unknown free text ("Note: …") is not a credit.
    if (!normalised.known) continue;
    for (const name of splitNames(m[2])) {
      out.credits.push({
        role: normalised.role,
        name,
        detail: normalised.detail,
        source,
      });
    }
  }
  return out;
}

/**
 * Does a Discogs credit scoped to track positions apply to the track we want?
 * Discogs writes `tracks` as "1", "1, 3", "1-4" or the vinyl positions "A1",
 * "B2"; a blank scope means the whole release.
 */
export function creditApplies(tracks: string | undefined, positions: string[]): boolean {
  if (!tracks || !tracks.trim() || !positions.length) return true;
  const wanted = new Set<string>();
  for (const part of tracks.split(/[,;]/)) {
    const token = part.trim();
    if (!token) continue;
    const span = token.match(/^(\d+)\s*[-–]\s*(\d+)$/);
    if (span) {
      for (let i = Number(span[1]); i <= Number(span[2]); i++) wanted.add(String(i));
    } else {
      wanted.add(token.toLowerCase());
    }
  }
  if (!wanted.size) return true;
  return positions.some((position) => {
    const p = String(position).trim().toLowerCase();
    if (!p) return false;
    if (wanted.has(p)) return true;
    const numeric = Number(p);
    return Number.isFinite(numeric) && wanted.has(String(numeric));
  });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "1959-03-02" → "2 Mar 1959"; a bare year or free text passes through. */
export function formatDate(value?: string): string | undefined {
  if (!value) return undefined;
  const iso = value.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const month = MONTHS[Number(iso[2]) - 1] ?? iso[2];
    return `${Number(iso[3])} ${month} ${iso[1]}`;
  }
  const ym = value.match(/^(\d{4})-(\d{2})$/);
  if (ym) return `${MONTHS[Number(ym[2]) - 1] ?? ym[2]} ${ym[1]}`;
  return value.trim() || undefined;
}
