import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  readdirSync,
  renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  replacePlayerStores,
  syncChromeDownloads,
  inspectDownloads,
  type SyncDeps,
  type DownloadKeys,
} from './sync.js';
import {
  readInventory,
  observeKeys,
  syncStatusLines,
  assessInventory,
  updateInventory,
  inventoryBannerText,
  priorInventoryWarning,
} from './inventory.js';

/** Every test gets its own root; production profile paths are never used. */
function fixtureRoot(): string {
  return mkdtempSync(join(tmpdir(), 'ytm-sync-fixture-'));
}

function writeStore(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
}

function readStore(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) out[name] = readFileSync(join(dir, name), 'utf8');
  return out;
}

const keys = (tracks: string[], albums: string[] = []): DownloadKeys => ({ tracks, albums });

test('partial copy failure leaves originals untouched and removes only staging', async () => {
  const root = fixtureRoot();
  try {
    const chrome = join(root, 'chrome', 'leveldb');
    const player = join(root, 'player', 'leveldb');
    const blob = join(root, 'player', 'blob');
    writeStore(chrome, { '000001.log': 'new-chrome-data' });
    writeStore(blob, { 'blob.bin': 'original-blob' });
    writeStore(player, { '000001.log': 'original-player-data' });

    let copies = 0;
    const fs: SyncDeps['fs'] = {
      cloneDir: (src, dest) => {
        copies++;
        if (copies === 2) {
          mkdirSync(dest, { recursive: true });
          writeFileSync(join(dest, 'partial'), 'half');
          throw new Error('injected partial copy failure');
        }
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, 'copied'), readFileSync(join(src, '000001.log')));
        return true;
      },
      rename: (from, to) => {
        throw new Error(`unexpected rename during staging: ${from} -> ${to}`);
      },
      rm: (path) => rmSync(path, { recursive: true, force: true }),
      exists: existsSync,
    };
    let verified = false;
    await assert.rejects(
      replacePlayerStores({
        pairs: [
          { src: chrome, target: player },
          { src: join(root, 'chrome', 'blob'), target: blob },
        ],
        nonce: 'test',
        fs,
        verify: async () => {
          verified = true;
        },
      }),
      /partial copy failure/,
    );
    assert.equal(verified, false);
    assert.deepEqual(readStore(player), { '000001.log': 'original-player-data' });
    assert.deepEqual(readStore(blob), { 'blob.bin': 'original-blob' });
    assert.equal(existsSync(`${player}.sync-stage-test`), false);
    assert.equal(existsSync(`${blob}.sync-stage-test`), false);
    // Untouched original was never moved or removed.
    assert.equal(existsSync(`${player}.pre-sync-test`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('partial swap failure restores swapped originals and removes only this attempt changes', async () => {
  const root = fixtureRoot();
  try {
    const src1 = join(root, 'src1');
    const src2 = join(root, 'src2');
    const target1 = join(root, 'target1');
    const target2 = join(root, 'target2');
    writeStore(src1, { a: 'new1' });
    writeStore(src2, { a: 'new2' });
    writeStore(target1, { a: 'old1' });
    writeStore(target2, { a: 'old2' });

    let renames = 0;
    const fs: SyncDeps['fs'] = {
      cloneDir: (src, dest) => {
        writeStore(dest, { a: readFileSync(join(src, 'a'), 'utf8') });
        return true;
      },
      rename: (from, to) => {
        renames++;
        // Swap target1 out (1), target1 staged in (2), then fail moving
        // target2 aside (3).
        if (renames === 3) throw new Error('injected rename failure');
        renameSync(from, to);
      },
      rm: (path) => rmSync(path, { recursive: true, force: true }),
      exists: existsSync,
    };
    await assert.rejects(
      replacePlayerStores({
        pairs: [
          { src: src1, target: target1 },
          { src: src2, target: target2 },
        ],
        nonce: 'swapfail',
        fs,
        verify: async () => assert.fail('verify must not run when swap failed'),
      }),
      /injected rename failure/,
    );
    assert.deepEqual(readStore(target1), { a: 'old1' });
    assert.deepEqual(readStore(target2), { a: 'old2' });
    assert.equal(existsSync(`${target1}.pre-sync-swapfail`), false);
    assert.equal(existsSync(`${target1}.sync-stage-swapfail`), false);
    assert.equal(existsSync(`${target2}.sync-stage-swapfail`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing previously-absent target is rolled back by deleting the incoming store only', async () => {
  const root = fixtureRoot();
  try {
    const src1 = join(root, 'src1');
    const src2 = join(root, 'src2');
    const target1 = join(root, 'target1');
    const absent = join(root, 'absent');
    writeStore(src1, { a: 'new1' });
    writeStore(src2, { a: 'new2' });
    writeStore(target1, { a: 'old1' });

    let renames = 0;
    const fs: SyncDeps['fs'] = {
      cloneDir: (src, dest) => {
        writeStore(dest, { a: readFileSync(join(src, 'a'), 'utf8') });
        return true;
      },
      rename: (from, to) => {
        renames++;
        if (renames === 3) throw new Error('injected failure after second staged move');
        renameSync(from, to);
      },
      rm: (path) => rmSync(path, { recursive: true, force: true }),
      exists: existsSync,
    };
    await assert.rejects(
      replacePlayerStores({
        pairs: [
          { src: src1, target: target1 },
          { src: src2, target: absent },
        ],
        nonce: 'absent',
        fs,
        verify: async () => undefined,
      }),
      /injected failure/,
    );
    assert.deepEqual(readStore(target1), { a: 'old1' });
    assert.equal(existsSync(absent), false);
    assert.equal(existsSync(`${absent}.pre-sync-absent`), false);
    assert.equal(existsSync(`${target1}.pre-sync-absent`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('restart failure rolls back the swapped stores and keeps backups until verification', async () => {
  const root = fixtureRoot();
  try {
    const src = join(root, 'src');
    const target = join(root, 'target');
    writeStore(src, { a: 'new' });
    writeStore(target, { a: 'old' });

    const clone = (from: string, to: string) => {
      writeStore(to, { a: readFileSync(join(from, 'a'), 'utf8') });
      return true;
    };
    await assert.rejects(
      replacePlayerStores({
        pairs: [{ src, target }],
        nonce: 'restart',
        fs: {
          cloneDir: clone,
          rename: (from, to) => {
            renameSync(from, to);
          },
          rm: (path) => rmSync(path, { recursive: true, force: true }),
          exists: existsSync,
        },
        verify: async () => {
          throw new Error('the headless player did not start after the sync');
        },
      }),
      /did not start/,
    );
    assert.deepEqual(readStore(target), { a: 'old' });
    assert.equal(existsSync(`${target}.pre-sync-restart`), false);
    assert.equal(existsSync(`${target}.sync-stage-restart`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validation failure preserves recoverable backups when rollback itself fails', async () => {
  const root = fixtureRoot();
  try {
    const src = join(root, 'src');
    const target = join(root, 'target');
    writeStore(src, { a: 'new' });
    writeStore(target, { a: 'old' });

    let failRestore = false;
    await assert.rejects(
      replacePlayerStores({
        pairs: [{ src, target }],
        nonce: 'broken',
        fs: {
          cloneDir: (from, to) => {
            writeStore(to, { a: readFileSync(join(from, 'a'), 'utf8') });
            return true;
          },
          rename: (from, to) => {
            if (failRestore) throw new Error('cannot restore backup');
            renameSync(from, to);
          },
          rm: (path) => rmSync(path, { recursive: true, force: true }),
          exists: existsSync,
        },
        verify: async () => {
          failRestore = true;
          throw new Error('expected IDs missing after validation');
        },
      }),
      (e: Error) => {
        assert.match(e.message, /expected IDs missing/);
        assert.match(e.message, /rollback incomplete; recoverable backups kept at/);
        assert.match(e.message, /target\.pre-sync-broken/);
        return true;
      },
    );
    // The backup is retained on disk and still holds the original content.
    assert.equal(existsSync(`${target}.pre-sync-broken`), true);
    assert.deepEqual(readStore(`${target}.pre-sync-broken`), { a: 'old' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('backups exist during verification and are cleaned only after success', async () => {
  const root = fixtureRoot();
  try {
    const src = join(root, 'src');
    const target = join(root, 'target');
    writeStore(src, { a: 'new' });
    writeStore(target, { a: 'old' });

    let backupsDuringVerify = false;
    const res = await replacePlayerStores({
      pairs: [{ src, target }],
      nonce: 'ok',
      fs: {
        cloneDir: (from, to) => {
          writeStore(to, { a: readFileSync(join(from, 'a'), 'utf8') });
          return true;
        },
        rename: renameSync,
        rm: (path) => rmSync(path, { recursive: true, force: true }),
        exists: existsSync,
      },
      verify: async () => {
        backupsDuringVerify =
          existsSync(`${target}.pre-sync-ok`) && readStore(`${target}.pre-sync-ok`).a === 'old';
      },
    });
    assert.equal(backupsDuringVerify, true);
    assert.deepEqual(res.backups, []);
    assert.deepEqual(readStore(target), { a: 'new' });
    assert.equal(existsSync(`${target}.pre-sync-ok`), false);
    assert.equal(existsSync(`${target}.sync-stage-ok`), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

interface SyncFixture {
  root: string;
  chromeProfile: string;
  playerProfile: string;
  stateDir: string;
  chromeLeveldb: string;
  chromeBlob: string;
  playerLeveldb: string;
  blob: string;
}

function makeSyncFixture(): SyncFixture {
  const root = fixtureRoot();
  const chromeProfile = join(root, 'chrome-profile');
  const playerProfile = join(root, 'player-profile', 'Default');
  const stateDir = join(root, 'state');
  const chromeLeveldb = join(
    chromeProfile,
    'IndexedDB',
    'https_music.youtube.com_0.indexeddb.leveldb',
  );
  const chromeBlob = join(chromeProfile, 'IndexedDB', 'https_music.youtube.com_0.indexeddb.blob');
  const playerLeveldb = join(
    playerProfile,
    'IndexedDB',
    'https_music.youtube.com_0.indexeddb.leveldb',
  );
  const blob = join(playerProfile, 'IndexedDB', 'https_music.youtube.com_0.indexeddb.blob');
  writeStore(chromeLeveldb, { '000001.log': 'chrome-store' });
  writeStore(chromeBlob, { 'blob.bin': 'chrome-media' });
  mkdirSync(stateDir, { recursive: true });
  return {
    root,
    chromeProfile,
    playerProfile,
    stateDir,
    chromeLeveldb,
    chromeBlob,
    playerLeveldb,
    blob,
  };
}

function baseDeps(stores: {
  chrome: () => Promise<DownloadKeys>;
  player: () => Promise<DownloadKeys>;
  target?: () => Promise<DownloadKeys>;
  running?: () => boolean;
  startOk?: () => boolean;
  push?: SyncDeps['pushChrome'];
}): Partial<SyncDeps> {
  return {
    readChrome: stores.chrome,
    readPlayer: stores.player,
    readTarget: stores.target ?? null,
    chromeRunning: () => false,
    stopPlayer: async () => undefined,
    startPlayer: async () => ({ running: stores.startOk ? stores.startOk() : true }),
    pushChrome:
      stores.push ??
      (async (keys) => ({ tracks: keys.tracks.length, albums: keys.albums.length, failed: 0 })),
    chromeProfile: () => '',
    playerProfile: () => '',
    stateDir: () => '',
  };
}

test('sync pull validates expected IDs, not matching counts, and rolls back wrong IDs', async () => {
  const f = makeSyncFixture();
  try {
    writeStore(f.playerLeveldb, { '000001.log': 'old-player' });
    writeStore(f.blob, { 'blob.bin': 'old-player-media' });
    let pulls = 0;
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-expected', 'track-other'], ['album-expected']),
        player: async () => keys([]),
        target: async () => keys(['track-expected', 'track-impostor'], ['album-expected']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await assert.rejects(
      syncChromeDownloads({ stateDir: f.stateDir, deps }),
      /does not contain the expected downloads after sync \(missing 1: track:track-other\)/,
    );
    // Same count (2 tracks / 1 album) but a missing/wrong ID must not count as success.
    pulls++;
    assert.equal(pulls, 1);
    assert.deepEqual(readStore(f.playerLeveldb), { '000001.log': 'old-player' });
    assert.deepEqual(readStore(f.blob), { 'blob.bin': 'old-player-media' });
    const leftovers = readdirSync(join(f.playerProfile, 'IndexedDB')).filter(
      (n) => n.includes('.pre-sync-') || n.includes('.sync-stage-'),
    );
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('sync pull refuses an unavailable target read and rolls back', async () => {
  const f = makeSyncFixture();
  try {
    writeStore(f.playerLeveldb, { '000001.log': 'old-player' });
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-1'], ['album-1']),
        player: async () => keys([]),
        target: async () => {
          throw new Error('offline storage unavailable');
        },
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await assert.rejects(
      syncChromeDownloads({ stateDir: f.stateDir, deps }),
      /offline storage unavailable/,
    );
    assert.deepEqual(readStore(f.playerLeveldb), { '000001.log': 'old-player' });
    assert.equal(existsSync(f.blob), false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('sync pull keeps backups through restart and validation, then cleans up on verified success', async () => {
  const f = makeSyncFixture();
  try {
    writeStore(f.playerLeveldb, { '000001.log': 'old-player' });
    let backupSeenAtRestart = false;
    let backupSeenAtValidation = false;
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-1', 'track-2'], ['album-1']),
        player: async () => keys([]),
        target: async () => keys(['track-1', 'track-2'], ['album-1']),
        startOk: () => {
          backupSeenAtRestart =
            existsSync(`${f.playerLeveldb}.pre-sync-test`.replace(/^.*$/s, (m) => m)) ||
            readdirSync(join(f.playerProfile, 'IndexedDB')).some((n) => n.includes('.pre-sync-'));
          return true;
        },
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
      readTarget: async () => {
        backupSeenAtValidation = readdirSync(join(f.playerProfile, 'IndexedDB')).some((n) =>
          n.includes('.pre-sync-'),
        );
        return keys(['track-1', 'track-2'], ['album-1']);
      },
    };
    const res = await syncChromeDownloads({ stateDir: f.stateDir, deps });
    assert.equal(res.pulled, true);
    assert.equal(res.tracks, 2);
    assert.equal(res.albums, 1);
    assert.equal(res.validatedCounts, 3);
    assert.equal(backupSeenAtRestart, true);
    assert.equal(backupSeenAtValidation, true);
    const leftovers = readdirSync(join(f.playerProfile, 'IndexedDB')).filter(
      (n) => n.includes('.pre-sync-') || n.includes('.sync-stage-'),
    );
    assert.deepEqual(leftovers, []);
    const inv = readInventory(f.stateDir);
    assert.deepEqual(inv?.entries[`player:${f.playerProfile}`]?.tracks, ['track-1', 'track-2']);
    assert.deepEqual(inv?.entries[`chrome-profile:${f.chromeProfile}`]?.albums, ['album-1']);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('unexpected zero in both profiles blocks sync, warns even when upToDate would be true, and persists inventory', async () => {
  const f = makeSyncFixture();
  try {
    let chromeState = keys(['track-1'], ['album-1']);
    let playerState = keys(['track-1'], ['album-1']);
    const deps = {
      ...baseDeps({
        chrome: async () => chromeState,
        player: async () => playerState,
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    const ok = await syncChromeDownloads({ stateDir: f.stateDir, deps });
    assert.equal(ok.upToDate, true);
    assert.equal(ok.inventory, undefined);

    // Simulate unexpected loss in both profiles.
    chromeState = keys([]);
    playerState = keys([]);
    const lost = await syncChromeDownloads({ stateDir: f.stateDir, deps, check: true });
    assert.equal(lost.blocked, true);
    assert.equal(lost.upToDate, false);
    assert.equal(lost.inventory?.status, 'unexpected-zero');
    assert.equal(lost.inventory?.bothProfilesEmpty, true);
    assert.match(lost.inventory?.summary ?? '', /not evidence/);
    assert.ok(lost.inventory?.guidance.some((g) => /--force/.test(g)));
    assert.ok(lost.inventory?.guidance.some((g) => /backup/i.test(g)));

    // Last-known inventory survives the zeros.
    const inv = readInventory(f.stateDir);
    assert.deepEqual(inv?.entries[`player:${f.playerProfile}`]?.tracks, ['track-1']);
    assert.deepEqual(inv?.entries[`chrome-profile:${f.chromeProfile}`]?.albums, ['album-1']);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('unexpected zero in one profile warns while first-use empty does not', async () => {
  const f = makeSyncFixture();
  try {
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-1']),
        player: async () => keys([]),
        target: async () => keys(['track-1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    // First use: both empty, no prior inventory -> informational, not suspicious.
    const firstUse = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps: {
        ...deps,
        readChrome: async () => keys([]),
        readPlayer: async () => keys([]),
      },
      check: true,
    });
    assert.equal(firstUse.inventory?.status, 'first-use-empty');
    assert.equal(firstUse.inventory?.suspicious, false);
    assert.equal(firstUse.upToDate, true);

    // Establish inventory from a nonempty read in both profiles.
    const seed = { ...deps, readPlayer: async () => keys(['track-1']) };
    await syncChromeDownloads({ stateDir: f.stateDir, deps: seed, check: true });
    // Only the player unexpectedly drops to zero.
    const zeroDeps = {
      ...seed,
      readPlayer: async () => keys([]),
      readChrome: async () => keys(['track-1']),
      readTarget: async () => keys(['track-1']),
    };
    // Inspecting (status/doctor) still flags the one-sided loss before any sync.
    const inspected = await inspectDownloads({
      chromeProfile: f.chromeProfile,
      playerProfile: f.playerProfile,
      stateDir: f.stateDir,
      deps: zeroDeps,
    });
    assert.equal(inspected.inventory.status, 'unexpected-zero');
    assert.equal(inspected.inventory.warnings.length, 1);
    assert.equal(inspected.inventory.warnings[0].source, 'player');
    assert.equal(inspected.inventory.bothProfilesEmpty, false);
    // Normal sync recovers the empty player from the intact Chrome store and
    // reports a healthy inventory afterwards (no lingering false warning).
    const recovered = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps: zeroDeps,
      check: false,
    });
    assert.equal(recovered.pulled, true);
    assert.equal(recovered.inventory, undefined);

    // Both profiles drop to zero: this cannot be recovered and blocks.
    const both = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps: { ...seed, readPlayer: async () => keys([]), readChrome: async () => keys([]) },
      check: true,
    });
    assert.equal(both.inventory?.warnings.length, 2);
    assert.equal(both.inventory?.bothProfilesEmpty, true);
    assert.equal(both.blocked, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('failed reads warn, preserve the inventory and never become an empty store', async () => {
  const f = makeSyncFixture();
  try {
    let fail = false;
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-1'], ['album-1']),
        player: async () => {
          if (fail) throw new Error('player store unreadable');
          return keys(['track-1'], ['album-1']);
        },
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    fail = true;
    const res = await syncChromeDownloads({ stateDir: f.stateDir, deps });
    assert.equal(res.blocked, true);
    assert.equal(res.inventory?.status, 'read-error');
    assert.match(res.inventory?.summary ?? '', /could not read player downloads/);
    assert.match(res.inventory?.warnings[0].message ?? '', /last-known inventory is preserved/);
    assert.deepEqual(readInventory(f.stateDir)?.entries[`player:${f.playerProfile}`]?.tracks, [
      'track-1',
    ]);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('inventory entries persist across a fresh sync call (restart) and are keyed by profile', async () => {
  const f = makeSyncFixture();
  try {
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['track-1']),
        player: async () => keys(['track-1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    const inv = readInventory(f.stateDir);
    assert.ok(inv);
    assert.equal(inv?.entries[`chrome-profile:${f.chromeProfile}`]?.source, 'chrome-profile');
    assert.equal(inv?.entries[`player:${f.playerProfile}`]?.profile, f.playerProfile);
    assert.ok(inv?.entries[`player:${f.playerProfile}`]?.verifiedAt);

    // A dropped ID (not just zero) on an otherwise empty profile still warns.
    const partial = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps: { ...deps, readPlayer: async () => keys([]), readChrome: async () => keys([]) },
      check: true,
    });
    assert.equal(partial.inventory?.status, 'unexpected-zero');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('observed keys helper ignores duplicate/empty ids', () => {
  const o = observeKeys('player', '/isolated/profile', {
    tracks: ['b', 'a', 'a', ''],
    albums: [],
  });
  assert.equal(o.state, 'ok');
  assert.deepEqual(o.tracks, ['a', 'b']);
});

test('status lines surface warnings and recovery steps even when the stores agree on zero', () => {
  const root = fixtureRoot();
  try {
    const playerProfile = join(root, 'player', 'Default');
    const chromeProfile = join(root, 'chrome');
    const prior = updateInventory(
      null,
      [
        observeKeys('player', playerProfile, keys(['t1'], ['a1'])),
        observeKeys('chrome-profile', chromeProfile, keys(['t1'], ['a1'])),
      ],
      '2026-12-18T00:00:00.000Z',
    );
    const assessment = assessInventory(
      [
        observeKeys('player', playerProfile, keys([])),
        observeKeys('chrome-profile', chromeProfile, keys([])),
      ],
      prior,
      root,
      { playerProfile },
    );
    assert.equal(assessment.status, 'unexpected-zero');
    assert.equal(assessment.bothProfilesEmpty, true);
    const lines = syncStatusLines({
      player: { tracks: 0, albums: 0 },
      chrome: { tracks: 0, albums: 0 },
      playerOnly: { tracks: 0, albums: 0 },
      chromeOnly: { tracks: 0, albums: 0 },
      chromeRunning: false,
      inventory: assessment,
    }).join('\n');
    assert.match(lines, /WARNING: download inventory may have been lost/);
    assert.match(lines, /Both the player and Chrome profiles now read zero/);
    assert.match(lines, /Recovery \(non-destructive\)/);
    assert.match(lines, /ytm sync --status/);
    assert.match(lines, /--force/);
    assert.match(lines, /backup/i);
    assert.match(lines, /cannot restore offline media/);
    assert.match(lines, new RegExp(playerProfile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('first-run empty status explains its limits instead of claiming loss', () => {
  const root = fixtureRoot();
  try {
    const playerProfile = join(root, 'player', 'Default');
    const assessment = assessInventory(
      [
        observeKeys('player', playerProfile, keys([])),
        observeKeys('chrome-profile', join(root, 'chrome'), keys([])),
      ],
      null,
      root,
      { playerProfile },
    );
    assert.equal(assessment.status, 'first-use-empty');
    assert.equal(assessment.warnings.length, 0);
    assert.match(assessment.summary ?? '', /first-use empty/);
    assert.match(assessment.summary ?? '', /cannot restore offline media/);
    const lines = syncStatusLines({
      player: { tracks: 0, albums: 0 },
      chrome: { tracks: 0, albums: 0 },
      playerOnly: { tracks: 0, albums: 0 },
      chromeOnly: { tracks: 0, albums: 0 },
      chromeRunning: false,
      inventory: assessment,
    }).join('\n');
    assert.match(lines, /first-use empty/);
    assert.match(lines, /Recovery \(non-destructive\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the TUI banner and CLI error hint stay visible after a suspicious sync state', () => {
  const root = fixtureRoot();
  try {
    const playerProfile = join(root, 'player', 'Default');
    const prior = updateInventory(
      null,
      [observeKeys('player', playerProfile, keys(['t1'], ['a1']))],
      '2026-12-18T00:00:00.000Z',
    );
    const zero = assessInventory([observeKeys('player', playerProfile, keys([]))], prior, root, {
      playerProfile,
    });
    assert.match(inventoryBannerText(zero) ?? '', /dropped to zero.*ytm sync --status/);
    const firstUse = assessInventory([], null, root, { playerProfile });
    assert.equal(inventoryBannerText(firstUse), null);
    assert.equal(priorInventoryWarning('player', playerProfile, root), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('writeInventory-path is isolated to the temporary root and preserves last verified IDs', () => {
  const root = fixtureRoot();
  try {
    const playerProfile = join(root, 'player', 'Default');
    let inv = updateInventory(
      null,
      [observeKeys('player', playerProfile, keys(['t1'], ['a1']))],
      '2026-12-18T00:00:00.000Z',
    );
    // Simulate an unexpected zero: updateInventory must ignore empty observations.
    inv = updateInventory(
      inv,
      [observeKeys('player', playerProfile, keys([]))],
      '2026-12-19T00:00:00.000Z',
    );
    assert.deepEqual(inv?.entries[`player:${playerProfile}`]?.tracks, ['t1']);
    assert.equal(inv?.entries[`player:${playerProfile}`]?.verifiedAt, '2026-12-18T00:00:00.000Z');
    // A later non-empty verified read updates the entry.
    inv = updateInventory(
      inv,
      [observeKeys('player', playerProfile, keys(['t2'], ['a1']))],
      '2026-12-20T00:00:00.000Z',
    );
    assert.deepEqual(inv?.entries[`player:${playerProfile}`]?.tracks, ['t2']);
    assert.equal(inv?.entries[`player:${playerProfile}`]?.verifiedAt, '2026-12-20T00:00:00.000Z');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fixtures never use the real profile or state paths', () => {
  const f = makeSyncFixture();
  try {
    const temp = tmpdir();
    for (const path of [f.chromeProfile, f.playerProfile, f.stateDir]) {
      assert.ok(path.startsWith(temp), `${path} must be under ${temp}`);
    }
    // Every sync in this file passes explicit fixture profiles and stateDir.
    assert.equal(typeof syncChromeDownloads, 'function');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('writeInventory failure throws without leaving a temp file and does not use production dirs', async () => {
  const root = fixtureRoot();
  try {
    const { writeInventory, inventoryPath } = await import('./inventory.js');
    const inv = updateInventory(
      null,
      [observeKeys('player', join(root, 'player', 'Default'), keys(['t1'], ['a1']))],
      '2026-12-18T00:00:00.000Z',
    );
    assert.ok(inv);
    // Make stateDir a file so mkdir/write fails deterministically.
    const blocked = join(root, 'not-a-dir');
    writeFileSync(blocked, 'x');
    assert.throws(() => writeInventory(inv, blocked));
    // A normal fixture path writes inside the temp root only.
    writeInventory(inv, root);
    assert.equal(readFileSync(inventoryPath(root), 'utf8').includes('"t1"'), true);
    assert.deepEqual(
      readdirSync(root).filter((n) => n.includes('.tmp-')),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('partial inventory loss is detected, flagged with missing IDs, and preserves prior evidence', async () => {
  const root = fixtureRoot();
  try {
    const { persistObservations } = await import('./inventory.js');
    const playerProfile = join(root, 'player', 'Default');
    let inv = persistObservations(
      [observeKeys('player', playerProfile, keys(['t1', 't2'], ['a1', 'a2']))],
      null,
      '2026-12-18T00:00:00.000Z',
      root,
    );
    // One album disappears, but some downloads remain.
    const observation = observeKeys('player', playerProfile, keys(['t1', 't2'], ['a1']));
    const assessment = assessInventory([observation], inv, root, { playerProfile });
    assert.equal(assessment.status, 'unexpected-loss');
    assert.equal(assessment.suspicious, true);
    assert.match(assessment.summary ?? '', /lost 1 previously verified item/);
    assert.match(assessment.summary ?? '', /missing 0 tracks \/ 1 album/);
    // Durable write keeps the missing ID as fallback evidence instead of erasing it.
    inv = persistObservations([observation], inv, '2026-12-19T00:00:00.000Z', root);
    const entry = readInventory(root)?.entries[`player:${playerProfile}`];
    assert.deepEqual(entry?.tracks, ['t1', 't2']);
    assert.deepEqual(entry?.albums, ['a1']);
    assert.deepEqual(entry?.previous?.albums, ['a1', 'a2']);
    assert.equal(entry?.previous?.verifiedAt, '2026-12-18T00:00:00.000Z');
    // Re-downloading the missing album clears the fallback.
    inv = persistObservations(
      [observeKeys('player', playerProfile, keys(['t1', 't2'], ['a1', 'a2']))],
      inv,
      '2026-12-20T00:00:00.000Z',
      root,
    );
    assert.equal(readInventory(root)?.entries[`player:${playerProfile}`]?.previous, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('failed rollback on a previously absent target reports no nonexistent backup', async () => {
  const root = fixtureRoot();
  try {
    const src = join(root, 'src');
    const absent = join(root, 'absent');
    writeStore(src, { a: 'new' });
    let failRemove = false;
    await assert.rejects(
      replacePlayerStores({
        pairs: [{ src, target: absent }],
        nonce: 'neg',
        fs: {
          cloneDir: (from, to) => {
            writeStore(to, { a: readFileSync(join(from, 'a'), 'utf8') });
            return true;
          },
          rename: renameSync,
          rm: (path) => {
            if (failRemove) throw new Error('cannot remove incoming store');
            rmSync(path, { recursive: true, force: true });
          },
          exists: existsSync,
        },
        verify: async () => {
          failRemove = true;
          throw new Error('validation failed');
        },
      }),
      (e: Error) => {
        assert.match(e.message, /validation failed/);
        assert.doesNotMatch(e.message, /recoverable backups kept/);
        assert.doesNotMatch(e.message, /pre-sync-neg/);
        return true;
      },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rollback stops the restarted player before restoring directories', async () => {
  const root = fixtureRoot();
  try {
    const src = join(root, 'src');
    const target = join(root, 'target');
    writeStore(src, { a: 'new' });
    writeStore(target, { a: 'old' });
    const events: string[] = [];
    await assert.rejects(
      replacePlayerStores({
        pairs: [{ src, target }],
        nonce: 'order',
        fs: {
          cloneDir: (from, to) => {
            writeStore(to, { a: readFileSync(join(from, 'a'), 'utf8') });
            return true;
          },
          rename: (from, to) => {
            events.push(`rename:${to}`);
            renameSync(from, to);
          },
          rm: (path) => {
            events.push(`rm:${path}`);
            rmSync(path, { recursive: true, force: true });
          },
          exists: existsSync,
        },
        verify: async () => {
          throw new Error('validation failed');
        },
        afterRollback: async () => {
          events.push('stop-player');
        },
      }),
      /validation failed/,
    );
    const stopAt = events.indexOf('stop-player');
    const restoreAt = events.findLastIndex((e) => e.startsWith('rename:') && e.endsWith('target'));
    assert.ok(stopAt >= 0);
    assert.ok(restoreAt > stopAt, `stop must precede restore: ${events.join(', ')}`);
    assert.deepEqual(readStore(target), { a: 'old' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing downloads database reports read-error instead of an authoritative empty store', async () => {
  const f = makeSyncFixture();
  try {
    const deps = {
      ...baseDeps({
        chrome: async () => {
          throw new Error('no downloads database in profile');
        },
        player: async () => keys(['track-1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    const inspected = await inspectDownloads({
      chromeProfile: f.chromeProfile,
      playerProfile: f.playerProfile,
      stateDir: f.stateDir,
      deps,
    });
    assert.equal(inspected.inventory.status, 'read-error');
    assert.equal(inspected.observations[0].state, 'unavailable');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('sync blocks partial loss when both sides changed and honors --force', async () => {
  const f = makeSyncFixture();
  try {
    let chromeState = keys(['t1', 't2'], ['a1']);
    let playerState = keys(['t1', 't2'], ['a1']);
    const deps = {
      ...baseDeps({
        chrome: async () => chromeState,
        player: async () => playerState,
        target: async () => keys(['t1', 't2'], ['a1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    // Player lost t2 but gained t3; Chrome lost nothing. With player-only t3,
    // normal sync would push then pull; partial loss makes it block first.
    playerState = keys(['t1', 't3'], ['a1']);
    chromeState = keys(['t1', 't2'], ['a1']);
    const blocked = await syncChromeDownloads({ stateDir: f.stateDir, deps, check: true });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.inventory?.status, 'unexpected-loss');
    const forced = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps,
      check: false,
      force: true,
    });
    assert.equal(forced.blocked, undefined);
    assert.equal(forced.pulled, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('forced pull resets the verified baseline so the next normal sync does not re-block', async () => {
  const f = makeSyncFixture();
  try {
    let chromeState = keys(['t1', 't2'], ['a1']);
    let playerState = keys(['t1', 't2'], ['a1']);
    const deps = {
      ...baseDeps({
        chrome: async () => chromeState,
        player: async () => playerState,
        target: async () => keys(['t1', 't2'], ['a1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    // Partial loss in player; forced pull accepts Chrome as the new baseline.
    playerState = keys(['t1'], ['a1']);
    const blocked = await syncChromeDownloads({ stateDir: f.stateDir, deps, check: false });
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.inventory?.status, 'unexpected-loss');
    const forced = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps,
      check: false,
      force: true,
    });
    assert.equal(forced.pulled, true);
    assert.equal(forced.inventory, undefined);
    // The forced pull in reality replaced the player store with Chrome's IDs.
    playerState = keys(['t1', 't2'], ['a1']);
    // Subsequent normal sync is healthy rather than re-blocking on old evidence.
    const next = await syncChromeDownloads({ stateDir: f.stateDir, deps, check: false });
    assert.equal(next.blocked, undefined);
    assert.equal(next.inventory, undefined);
    assert.equal(next.upToDate, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('--to-chrome pushes from an intact player into a lost Chrome store without --force', async () => {
  const f = makeSyncFixture();
  try {
    let chromeState = keys(['t1'], ['a1']);
    let playerState = keys(['t1'], ['a1']);
    const deps = {
      ...baseDeps({
        chrome: async () => chromeState,
        player: async () => playerState,
        push: async (pushedKeys) => {
          chromeState = pushedKeys;
          return { tracks: pushedKeys.tracks.length, albums: pushedKeys.albums.length, failed: 0 };
        },
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    // Chrome drops to zero while the player still holds the downloads.
    chromeState = keys([]);
    const inspected = await inspectDownloads({
      chromeProfile: f.chromeProfile,
      playerProfile: f.playerProfile,
      stateDir: f.stateDir,
      deps,
    });
    assert.equal(inspected.inventory.status, 'unexpected-zero');
    assert.equal(inspected.inventory.warnings[0].source, 'chrome-profile');
    // The shouldBlock check for --to-chrome allows this; push itself is
    // mocked out here by observing that sync does not return blocked.
    const res = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps,
      toChrome: true,
      check: true,
    });
    assert.equal(res.blocked, undefined);
    assert.equal(res.pushed?.tracks, 1);
    assert.equal(res.pushed?.albums, 1);
    assert.deepEqual(chromeState, keys(['t1'], ['a1']));
    assert.equal(res.upToDate, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('one-sided player loss is not auto-recovered when Chrome also lost items', async () => {
  const f = makeSyncFixture();
  try {
    let chromeState = keys(['t1', 't2'], ['a1']);
    let playerState = keys(['t1', 't2'], ['a1']);
    const deps = {
      ...baseDeps({
        chrome: async () => chromeState,
        player: async () => playerState,
        target: async () => keys(['t1'], ['a1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    playerState = keys([]);
    chromeState = keys(['t1'], ['a1']);
    const res = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps,
      check: true,
    });
    assert.equal(res.blocked, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('missing downloads database on a first-use profile is empty, not a read error', async () => {
  const f = makeSyncFixture();
  try {
    rmSync(f.chromeLeveldb, { recursive: true, force: true });
    rmSync(f.chromeBlob, { recursive: true, force: true });
    const deps = {
      ...baseDeps({
        chrome: async () => keys([]),
        player: async () => keys([]),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    const first = await inspectDownloads({
      chromeProfile: f.chromeProfile,
      playerProfile: f.playerProfile,
      stateDir: f.stateDir,
      deps,
    });
    assert.equal(first.inventory.status, 'first-use-empty');
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('--force resets the verified baseline when both profiles are already empty', async () => {
  const f = makeSyncFixture();
  try {
    const deps = {
      ...baseDeps({
        chrome: async () => keys(['t1'], ['a1']),
        player: async () => keys(['t1'], ['a1']),
      }),
      chromeProfile: () => f.chromeProfile,
      playerProfile: () => f.playerProfile,
      stateDir: () => f.stateDir,
    };
    await syncChromeDownloads({ stateDir: f.stateDir, deps });
    const emptyDeps = {
      ...deps,
      readChrome: async () => keys([]),
      readPlayer: async () => keys([]),
    };
    const forced = await syncChromeDownloads({
      stateDir: f.stateDir,
      deps: emptyDeps,
      force: true,
    });
    assert.notEqual(forced.inventory?.status, 'unexpected-zero');
    assert.notEqual(forced.inventory?.status, 'unexpected-loss');
    const next = await syncChromeDownloads({ stateDir: f.stateDir, deps: emptyDeps });
    assert.equal(next.blocked, undefined);
    assert.notEqual(next.inventory?.suspicious, true);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('corrupt inventory file is reported as suspicious and preserves the file', async () => {
  const root = fixtureRoot();
  try {
    const { inventoryPath, inventoryIsCorrupt } = await import('./inventory.js');
    const playerProfile = join(root, 'player', 'Default');
    writeFileSync(inventoryPath(root), '{not json');
    assert.equal(inventoryIsCorrupt(root), true);
    const assessment = assessInventory(
      [observeKeys('player', playerProfile, keys([]))],
      null,
      root,
      { playerProfile },
    );
    assert.equal(assessment.status, 'corrupt');
    assert.equal(assessment.suspicious, true);
    assert.match(assessment.summary ?? '', /corrupt/);
    assert.equal(readFileSync(inventoryPath(root), 'utf8'), '{not json');
    // Malformed entries are rejected cleanly rather than crashing callers.
    writeFileSync(
      inventoryPath(root),
      JSON.stringify({ version: 1, updatedAt: 'x', entries: { bad: {} } }),
    );
    assert.equal(readInventory(root), null);
    assert.doesNotThrow(() =>
      assessInventory([observeKeys('player', playerProfile, keys(['t1']))], null, root, {
        playerProfile,
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
