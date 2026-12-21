/**
 * Durable last-known verified download inventory and loss detection.
 *
 * Offline downloads live only in replaceable IndexedDB stores, so an empty
 * store can silently look "up to date" once both profiles agree on zero. The
 * inventory is kept in ytm's own state directory, outside either profile, and
 * is only ever promoted from a successful, authoritative, non-empty read.
 */
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir } from './platform.js';

export const INVENTORY_VERSION = 1;

export type InventorySource = 'player' | 'chrome-profile';

export interface InventoryKeys {
  tracks: string[];
  albums: string[];
}

export interface InventoryEntry {
  source: InventorySource;
  profile: string;
  tracks: string[];
  albums: string[];
  verifiedAt: string;
  /** Earlier verified IDs dropped by a later non-empty read, kept as evidence. */
  previous?: {
    tracks: string[];
    albums: string[];
    verifiedAt: string;
  };
}

export interface DownloadInventory {
  version: number;
  updatedAt: string;
  entries: Record<string, InventoryEntry>;
}

export interface InventoryObservation {
  source: InventorySource;
  profile: string;
  state: 'ok' | 'empty' | 'unavailable';
  tracks?: string[];
  albums?: string[];
  error?: string;
}

export interface InventoryWarning {
  kind: 'unexpected-zero' | 'unexpected-loss' | 'unavailable-read';
  source: InventorySource;
  profile: string;
  message: string;
  prior?: { tracks: number; albums: number; verifiedAt: string };
  error?: string;
}

export type InventoryStatus =
  | 'ok'
  | 'first-use-empty'
  | 'unexpected-zero'
  | 'unexpected-loss'
  | 'read-error'
  | 'corrupt';

export interface InventoryAssessment {
  status: InventoryStatus;
  suspicious: boolean;
  warnings: InventoryWarning[];
  /** Both the player and Chrome reads came back empty. */
  bothProfilesEmpty: boolean;
  summary: string | null;
  guidance: string[];
  inventoryPath: string;
}

export function inventoryPath(dir = stateDir()): string {
  return join(dir, 'download-inventory.json');
}

export function inventoryKey(source: InventorySource, profile: string): string {
  return `${source}:${profile}`;
}

function cleanIds(values: string[] | undefined): string[] {
  return [...new Set((values ?? []).filter((id): id is string => Boolean(id)))].sort();
}

function readFileInventory(dir: string): DownloadInventory | null {
  try {
    const parsed = JSON.parse(readFileSync(inventoryPath(dir), 'utf8')) as DownloadInventory;
    if (
      parsed?.version !== INVENTORY_VERSION ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null
    ) {
      return null;
    }
    for (const entry of Object.values(parsed.entries)) {
      if (
        !entry ||
        !Array.isArray(entry.tracks) ||
        !Array.isArray(entry.albums) ||
        typeof entry.verifiedAt !== 'string'
      ) {
        return null;
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

/** Is there an inventory file on disk that cannot be parsed/validated? */
export function inventoryIsCorrupt(dir = stateDir()): boolean {
  try {
    readFileSync(inventoryPath(dir), 'utf8');
  } catch {
    return false;
  }
  return readFileInventory(dir) === null;
}

export { readFileInventory as readInventory };

export function writeInventory(inventory: DownloadInventory, dir = stateDir()): void {
  mkdirSync(dir, { recursive: true });
  const target = inventoryPath(dir);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, JSON.stringify(inventory));
    renameSync(temp, target);
  } catch (e) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best effort cleanup; the write error below is still reported */
    }
    throw e;
  }
}

/** Look up the last-known entry for one source/profile. */
export function findInventoryEntry(
  inventory: DownloadInventory | null,
  source: InventorySource,
  profile: string,
): InventoryEntry | null {
  if (!inventory) return null;
  return inventory.entries[inventoryKey(source, profile)] ?? null;
}

/** Record a user-confirmed `--force` state as the new verified baseline. */
export function resetInventoryEntry(
  existing: DownloadInventory | null,
  source: InventorySource,
  profile: string,
  keys: InventoryKeys,
  verifiedAt: string,
  opts: { allowEmpty?: boolean } = {},
): DownloadInventory | null {
  const tracks = cleanIds(keys.tracks);
  const albums = cleanIds(keys.albums);
  if (!tracks.length && !albums.length && !opts.allowEmpty) return existing;
  const current: DownloadInventory = existing ?? {
    version: INVENTORY_VERSION,
    updatedAt: verifiedAt,
    entries: {},
  };
  return {
    version: INVENTORY_VERSION,
    updatedAt: verifiedAt,
    entries: {
      ...current.entries,
      [inventoryKey(source, profile)]: {
        source,
        profile,
        tracks,
        albums,
        verifiedAt,
      },
    },
  };
}

export function observeKeys(
  source: InventorySource,
  profile: string,
  keys: InventoryKeys,
): InventoryObservation {
  const tracks = cleanIds(keys.tracks);
  const albums = cleanIds(keys.albums);
  return {
    source,
    profile,
    state: tracks.length || albums.length ? 'ok' : 'empty',
    tracks,
    albums,
  };
}

export function unavailableObservation(
  source: InventorySource,
  profile: string,
  error: string,
): InventoryObservation {
  return { source, profile, state: 'unavailable', error };
}

/**
 * Add non-empty verified observations to an inventory. Empty reads are never
 * written over a non-empty entry: that is the case this module exists to spot.
 */
export function updateInventory(
  existing: DownloadInventory | null,
  observations: InventoryObservation[],
  verifiedAt: string,
): DownloadInventory | null {
  let next: DownloadInventory | null = existing;
  for (const observation of observations) {
    if (observation.state !== 'ok') continue;
    const tracks = cleanIds(observation.tracks);
    const albums = cleanIds(observation.albums);
    if (!tracks.length && !albums.length) continue;
    const key = inventoryKey(observation.source, observation.profile);
    const current: DownloadInventory = next ?? {
      version: INVENTORY_VERSION,
      updatedAt: verifiedAt,
      entries: {},
    };
    const old = current.entries[key];
    let previous = old?.previous;
    if (old) {
      const expectedTracks = new Set([...old.tracks, ...(old.previous?.tracks ?? [])]);
      const expectedAlbums = new Set([...old.albums, ...(old.previous?.albums ?? [])]);
      const dropped =
        [...expectedTracks].some((id) => !tracks.includes(id)) ||
        [...expectedAlbums].some((id) => !albums.includes(id));
      if (dropped) {
        previous = {
          tracks: [...expectedTracks].sort(),
          albums: [...expectedAlbums].sort(),
          verifiedAt: old.previous?.verifiedAt ?? old.verifiedAt,
        };
      } else if (old.previous) {
        // Everything previously recorded is present again; clear the old fallback.
        previous = undefined;
      }
    }
    next = {
      version: INVENTORY_VERSION,
      updatedAt: verifiedAt,
      entries: {
        ...current.entries,
        [key]: {
          source: observation.source,
          profile: observation.profile,
          tracks,
          albums,
          verifiedAt,
          ...(previous ? { previous } : {}),
        },
      },
    };
  }
  return next === existing ? existing : next;
}

export function persistObservations(
  observations: InventoryObservation[],
  existing: DownloadInventory | null,
  verifiedAt: string,
  dir = stateDir(),
): DownloadInventory | null {
  const next = updateInventory(existing, observations, verifiedAt);
  if (next && next !== existing) writeInventory(next, dir);
  return next ?? existing;
}

/** Guidance is deliberately non-destructive and never starts a recovery. */
export function inventoryBannerText(assessment: InventoryAssessment): string | null {
  if (assessment.status === 'ok') return null;
  if (assessment.status === 'first-use-empty') {
    return 'No downloads yet (no prior inventory); metadata cannot restore offline media';
  }
  if (assessment.status === 'corrupt') {
    return 'Download inventory is corrupt — inspect it before syncing (do not --force)';
  }
  const prefix =
    assessment.status === 'unexpected-zero'
      ? 'Download inventory dropped to zero'
      : assessment.status === 'unexpected-loss'
        ? 'Download inventory lost previously verified items'
        : 'Download inventory could not be read';
  return `${prefix} — run ytm sync --status (do not --force)`;
}

export function syncStatusLines(opts: {
  player: { tracks: number; albums: number };
  chrome: { tracks: number; albums: number };
  playerOnly: { tracks: number; albums: number };
  chromeOnly: { tracks: number; albums: number };
  chromeRunning: boolean;
  inventory: InventoryAssessment;
}): string[] {
  const { player, chrome, playerOnly, chromeOnly, inventory } = opts;
  const lines = [
    `player: ${player.tracks} tracks / ${player.albums} albums`,
    `chrome: ${chrome.tracks} tracks / ${chrome.albums} albums`,
    `only in player: ${playerOnly.tracks} tracks / ${playerOnly.albums} albums`,
    `only in Chrome: ${chromeOnly.tracks} tracks / ${chromeOnly.albums} albums`,
    `Chrome ${opts.chromeRunning ? 'is running' : 'is quit'}`,
  ];
  if (inventory.status !== 'ok') {
    if (inventory.summary) lines.push(inventory.summary);
    if (inventory.guidance.length) {
      lines.push('', 'Recovery (non-destructive):');
      for (const step of inventory.guidance) lines.push(`  - ${step}`);
    }
  }
  return lines;
}

export function recoveryGuidance(
  dir = stateDir(),
  opts: { playerProfile?: string } = {},
): string[] {
  const file = inventoryPath(dir);
  const player = opts.playerProfile ?? join(dir, 'headless', 'Default');
  return [
    'Check the account and profile before changing anything: run "ytm doctor", "ytm sync --status", and "ytm downloads --ids --source player" (use "--source chrome-profile --profile <dir>" or YTM_CHROME_PROFILE for another Chrome profile).',
    'Do not run "ytm sync --force", clear profile data, or start a bulk re-download: two empty profiles agreeing on zero does not prove the loss was intentional.',
    `Preserve what remains first: quit ytm and Chrome, then copy "${player}", the Chrome profile's IndexedDB folder, and "${file}" to a separate backup location.`,
    'Inspect the last-known inventory and any "*.pre-sync-*" or "*.sync-*" backup folders beside the IndexedDB stores; compare their IDs with the stores before restoring anything.',
    'Recover selectively: if one profile still holds the expected IDs, confirm that profile first and run the normal "ytm sync" (without --force); to restore a backup, copy the current folder aside and restore only the missing IDs/files. No automatic bulk recovery is performed.',
    'Limits: with no prior verified inventory an empty library cannot be distinguished from first use, and download IDs or cached titles alone cannot restore offline media; only a profile/media backup or downloading again can restore the media.',
  ];
}

export function assessInventory(
  observations: InventoryObservation[],
  inventory: DownloadInventory | null,
  dir = stateDir(),
  opts: { playerProfile?: string } = {},
): InventoryAssessment {
  const warnings: InventoryWarning[] = [];
  const corrupt = inventoryIsCorrupt(dir);
  let zeroObservations = 0;
  let anyEmpty = false;
  let anyOk = false;
  const emptySources: InventorySource[] = [];

  for (const observation of observations) {
    const prior = findInventoryEntry(inventory, observation.source, observation.profile);
    const priorCount = prior ? prior.tracks.length + prior.albums.length : 0;
    if (observation.state === 'unavailable') {
      warnings.push({
        kind: 'unavailable-read',
        source: observation.source,
        profile: observation.profile,
        error: observation.error ?? 'unknown error',
        message: `could not read ${observation.source} downloads (${observation.profile}): ${
          observation.error ?? 'unknown error'
        }${
          priorCount
            ? `; last-known inventory is preserved (${priorCount} item${
                priorCount === 1 ? '' : 's'
              }, verified ${prior?.verifiedAt})`
            : '; no prior inventory is recorded for this profile'
        }`,
        prior: prior
          ? {
              tracks: prior.tracks.length,
              albums: prior.albums.length,
              verifiedAt: prior.verifiedAt,
            }
          : undefined,
      });
      continue;
    }

    const tracks = cleanIds(observation.tracks);
    const albums = cleanIds(observation.albums);
    const currentCount = tracks.length + albums.length;
    if (currentCount > 0) {
      anyOk = true;
      if (prior) {
        const expectedTracks = new Set([...prior.tracks, ...(prior.previous?.tracks ?? [])]);
        const expectedAlbums = new Set([...prior.albums, ...(prior.previous?.albums ?? [])]);
        const currentTrackSet = new Set(tracks);
        const currentAlbumSet = new Set(albums);
        const missingTracks = [...expectedTracks].filter((id) => !currentTrackSet.has(id));
        const missingAlbums = [...expectedAlbums].filter((id) => !currentAlbumSet.has(id));
        const missingCount = missingTracks.length + missingAlbums.length;
        if (missingCount > 0) {
          warnings.push({
            kind: 'unexpected-loss',
            source: observation.source,
            profile: observation.profile,
            message: `${observation.source} downloads lost ${missingCount} previously verified item${
              missingCount === 1 ? '' : 's'
            } (missing ${missingTracks.length} track${
              missingTracks.length === 1 ? '' : 's'
            } / ${missingAlbums.length} album${
              missingAlbums.length === 1 ? '' : 's'
            }; previously ${expectedTracks.size} tracks / ${expectedAlbums.size} albums, verified ${
              prior.verifiedAt
            }): ${observation.profile}`,
            prior: {
              tracks: expectedTracks.size,
              albums: expectedAlbums.size,
              verifiedAt: prior.verifiedAt,
            },
          });
        }
      }
      continue;
    }

    anyEmpty = true;
    emptySources.push(observation.source);
    zeroObservations++;
    if (priorCount > 0 && prior) {
      warnings.push({
        kind: 'unexpected-zero',
        source: observation.source,
        profile: observation.profile,
        message: `${observation.source} downloads dropped to zero (previously ${prior.tracks.length} track${
          prior.tracks.length === 1 ? '' : 's'
        } / ${prior.albums.length} album${
          prior.albums.length === 1 ? '' : 's'
        }, verified ${prior.verifiedAt}): ${observation.profile}`,
        prior: {
          tracks: prior.tracks.length,
          albums: prior.albums.length,
          verifiedAt: prior.verifiedAt,
        },
      });
    }
  }

  const unexpected = warnings.filter((w) => w.kind === 'unexpected-zero');
  const partial = warnings.filter((w) => w.kind === 'unexpected-loss');
  const unavailable = warnings.filter((w) => w.kind === 'unavailable-read');
  const bothProfilesEmpty =
    emptySources.includes('player') &&
    emptySources.includes('chrome-profile') &&
    zeroObservations >= 2;

  let status: InventoryStatus;
  let summary: string | null = null;
  if (corrupt) {
    status = 'corrupt';
    summary = `WARNING: download inventory at ${inventoryPath(dir)} is corrupt or unreadable; preserving the file and refusing automatic changes until it is inspected.`;
  } else if (unexpected.length) {
    status = 'unexpected-zero';
    summary = `WARNING: download inventory may have been lost: ${unexpected
      .map((w) => w.message)
      .join('; ')}.${
      bothProfilesEmpty
        ? ' Both the player and Chrome profiles now read zero; agreement between empty profiles is not evidence that the reset was intentional.'
        : ''
    }`;
  } else if (partial.length) {
    status = 'unexpected-loss';
    summary = `WARNING: download inventory lost previously verified items: ${partial
      .map((w) => w.message)
      .join('; ')}. Remaining downloads do not match the last-known verified inventory.`;
  } else if (unavailable.length) {
    status = 'read-error';
    summary = `WARNING: download inventory could not be read: ${unavailable
      .map((w) => w.message)
      .join('; ')}. The read is unavailable, not an intentional empty library.`;
  } else if (anyEmpty && !anyOk) {
    status = 'first-use-empty';
    summary =
      'No downloads are recorded in either profile and no prior verified inventory exists; treating this as a first-use empty library. Metadata alone cannot restore offline media.';
  } else {
    status = 'ok';
  }

  const guidance = status === 'ok' ? [] : recoveryGuidance(dir, opts);

  return {
    status,
    suspicious:
      status === 'unexpected-zero' ||
      status === 'unexpected-loss' ||
      status === 'read-error' ||
      status === 'corrupt',
    warnings,
    bothProfilesEmpty,
    summary,
    guidance,
    inventoryPath: inventoryPath(dir),
  };
}

/**
 * One-line warning for CLI/TUI error paths when a store reads empty or fails
 * but a prior verified inventory says it used to hold downloads.
 */
export function priorInventoryWarning(
  source: InventorySource,
  profile: string | null | undefined,
  dir = stateDir(),
): string {
  if (!profile) return '';
  const entry = findInventoryEntry(readFileInventory(dir), source, profile);
  if (!entry) return '';
  const count = entry.tracks.length + entry.albums.length;
  if (!count) return '';
  return `WARNING: ${source} downloads dropped to zero (last verified inventory: ${entry.tracks.length} track${
    entry.tracks.length === 1 ? '' : 's'
  } / ${entry.albums.length} album${
    entry.albums.length === 1 ? '' : 's'
  }, ${entry.verifiedAt}). Do not force-sync or clear data; run "ytm sync --status" and "ytm doctor" for recovery steps.`;
}
