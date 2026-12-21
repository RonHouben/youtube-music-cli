#!/usr/bin/env node
import { Command } from 'commander';
import {
  accountName,
  albumPlaylistId,
  albumTracks,
  findLibraryAlbum,
  findPlaylist,
  libraryAlbums,
  libraryPlaylists,
  playlistTracks,
  searchAlbums,
  searchPlaylists,
  searchSongs,
  type AlbumRef,
  type SongRef,
} from './api.js';
import { readChromeCookies } from './chrome-cookies.js';
import {
  HEADLESS_PORT,
  HEADLESS_PROFILE,
  headlessStatus,
  loginHeadless,
  startHeadless,
  stopHeadless,
} from './cdp.js';
import { Client } from './client.js';
import { formatDate, groupCredits, type SongInfo, type SourceStatus } from './credits.js';
import { songInfo } from './info.js';
import {
  DEFAULT_MAP,
  DEFAULT_MAP_SHIFT,
  findHelper,
  applyRemap,
  clearRemap,
  listPedals,
  parseMap,
  pedalHint,
  watchPedal,
  type PedalAction,
} from './hid.js';
import { loopBetween, loopPhase, markLoop, NO_LOOP, type LoopState } from './loop.js';
import { runCalibration, saveCalibration, suggestedMap, summarise } from './pedal-guide.js';
import { parseSeek } from './time.js';
import {
  listOffline,
  loadOfflineIndex,
  normTitle,
  reportJson,
  type OfflineIndex,
} from './offline.js';
import { inspectDownloads, syncChromeDownloads } from './sync.js';
import { syncStatusLines } from './inventory.js';
import { downloadTarget } from './download.js';
import { runTui } from './tui/app.js';
import { parseVisualizerChoice, VISUALIZER_CHOICES } from './tui/mood.js';
import { wrapText } from './tui/term.js';

const program = new Command();
const client = new Client();

program
  .name('ytm')
  .description('Control the signed-in YouTube Music client from the terminal')
  .version('1.6.0')
  .option('--json', 'JSON output (the default)')
  .option('--text', 'human-readable output instead of JSON')
  .option(
    '--offline',
    'only use downloaded songs; play and queue fail, reads filter (also YTM_OFFLINE=1)',
  )
  .option('--headless', 'run the private headless Chrome player (the default, and only backend)')
  .showHelpAfterError();

const isText = () => Boolean(program.opts().text);
const out = (data: unknown, human: string) => {
  if (isText()) console.log(human);
  else console.log(JSON.stringify(data, null, 2));
};
const log = (msg: string) => console.error(msg);
const fail = (e: unknown): never => {
  const message = e instanceof Error ? e.message : String(e);
  console.error(isText() ? `error: ${message}` : JSON.stringify({ error: message }, null, 2));
  process.exit(1);
};

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

/** How one source reads in the `--text` view. */
function sourceLine(source: SourceStatus): string {
  if (source.ok) return `${source.name} ✓`;
  const detail = source.detail ?? '';
  if (/^(set |disabled|offline)/.test(detail)) return `${source.name} · ${detail}`;
  return `${source.name} ✗${detail ? ` ${detail}` : ''}`;
}

/** The `--text` view of a `SongInfo`. */
function renderSongInfo(info: SongInfo): string {
  const lines: string[] = [];
  const track = info.track;
  lines.push(`${track.title}${track.artist ? ` — ${track.artist}` : ''}`);

  const albumLine = [
    info.album?.title ?? track.album,
    info.album?.year,
    info.album?.label &&
      `${info.album.label}${info.album.catalog ? ` (${info.album.catalog})` : ''}`,
  ]
    .filter(Boolean)
    .join(' · ');
  if (albumLine) lines.push(albumLine);

  const recorded = formatDate(info.recording?.date);
  if (recorded || info.recording?.studio) {
    const where = info.recording?.studio ? ` at ${info.recording.studio}` : '';
    lines.push('', `Recorded  ${recorded ?? 'unknown date'}${where}`);
  }

  if (info.credits.length) {
    lines.push('', 'PERSONNEL');
    const groups = groupCredits(info.credits);
    const labels = groups.map((g) => (g.detail ? `${g.role} · ${g.detail}` : g.role));
    const width = Math.min(22, Math.max(4, ...labels.map((l) => l.length)));
    groups.forEach((group, i) => {
      lines.push(`  ${labels[i].padEnd(width)}  ${group.names.join(', ')}`);
    });
  }

  if (info.notes.length) {
    lines.push('', 'NOTES');
    for (const note of info.notes) {
      for (const [i, line] of wrapText(note.text, 74).entries()) {
        lines.push(`  ${i === 0 ? (note.kind === 'fact' ? '★' : '▸') : ' '} ${line}`);
      }
      lines.push('');
    }
    if (lines[lines.length - 1] === '') lines.pop();
  }

  lines.push('', `SOURCES  ${info.sources.map(sourceLine).join('  ')}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------- offline
const offlineMode = () =>
  Boolean(program.opts().offline) || /^(1|true|yes|on)$/i.test(process.env.YTM_OFFLINE ?? '');

let indexPromise: Promise<OfflineIndex> | null = null;
/** The downloads of the player being driven; throws with a hint when empty. */
function offlineIndex(names = false): Promise<OfflineIndex> {
  indexPromise ??= loadOfflineIndex(client, { names });
  return indexPromise;
}

const notDownloaded = (what: string) =>
  new Error(
    `${what} is not downloaded; offline mode only uses downloaded songs (drop --offline to play it online)`,
  );

/** Did any downloaded album carry this title? Cheap stand-in for a playlist id. */
function titleMatches(idx: OfflineIndex, title: string): boolean {
  const key = normTitle(title);
  return Boolean(key) && idx.albumTitles.has(key);
}

async function albumIsDownloaded(a: AlbumRef, idx: OfflineIndex): Promise<boolean> {
  const pid = await albumPlaylistId(a.browseId).catch(() => undefined);
  return Boolean(pid && idx.albums.has(pid));
}

/** Filter library/search albums down to the downloaded ones, with limited fan-out. */
async function downloadedAlbums(albums: AlbumRef[], idx: OfflineIndex): Promise<AlbumRef[]> {
  // When the player can name its downloads, titles are free; resolving every
  // album's playlist id would cost one API call per album.
  if (idx.named) return albums.filter((a) => titleMatches(idx, a.title));
  const keep: boolean[] = new Array(albums.length).fill(false);
  let next = 0;
  const worker = async () => {
    while (next < albums.length) {
      const i = next++;
      keep[i] = await albumIsDownloaded(albums[i], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, albums.length) }, worker));
  return albums.filter((_, i) => keep[i]);
}

/** Best downloaded match for a query, searched in order. */
function downloadedSong(songs: SongRef[], idx: OfflineIndex): SongRef | undefined {
  return songs.find((s) => idx.tracks.has(s.videoId));
}

/**
 * Online: keep a copy of what is about to play. A song's row menu shows
 * "Remove download" when the file is already stored, so this is a no-op there.
 */
async function downloadSong(song: SongRef): Promise<string> {
  try {
    if (!(await client.searchPage(`${song.title} ${song.artist}`))) return 'search_failed';
    const res = await client.downloadRow('ytmusic-responsive-list-item-renderer', {
      title: song.title,
      artist: song.artist,
    });
    return res.ok ? res.action : 'menu_failed';
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function downloadAlbum(a: AlbumRef): Promise<string> {
  try {
    const res = await client.setAlbumDownload(a.title, true);
    return res.action;
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function playSong(query: string) {
  const songs = await searchSongs(query, 5);
  if (!songs.length) throw new Error(`No songs found for "${query}"`);
  if (offlineMode()) {
    const pick = downloadedSong(songs, await offlineIndex());
    if (!pick) throw notDownloaded(`"${query}"`);
    const state = await client.playVideo(pick.videoId);
    return out(
      { played: pick, state, offline: true },
      `▶ ${pick.title} — ${pick.artist} (offline)`,
    );
  }
  const pick = songs[0];
  const download = await downloadSong(pick);
  const state = await client.playVideo(pick.videoId);
  out({ played: pick, state, download }, `▶ ${pick.title} — ${pick.artist}`);
}

async function playAlbumQuery(query: string) {
  const lib = await findLibraryAlbum(query);
  if (lib) {
    const pid = await albumPlaylistId(lib.browseId);
    if (!pid) throw new Error(`No playlist id for album "${lib.title}"`);
    return await playAlbum(lib, pid);
  }
  const albums = await searchAlbums(query, 5);
  if (!albums.length) throw new Error(`No albums found for "${query}"`);
  const pick = albums[0];
  const pid = await albumPlaylistId(pick.browseId);
  if (!pid) throw new Error(`No playlist id for album "${pick.title}"`);
  await playAlbum(pick, pid);
}

async function playAlbum(a: AlbumRef, playlistId: string) {
  if (offlineMode()) {
    const idx = await offlineIndex(true);
    if (!idx.albums.has(playlistId)) throw notDownloaded(`Album "${a.title}"`);
    const state = await client.playPlaylist(playlistId);
    return out({ album: a, state, offline: true }, `▶ Album: ${a.title} — ${a.artist} (offline)`);
  }
  const download = await downloadAlbum(a);
  const state = await client.playPlaylist(playlistId);
  out({ album: a, state, download }, `▶ Album: ${a.title} — ${a.artist}`);
}

// ---------------------------------------------------------------- playback
program
  .command('play <query>')
  .description('search and play a song (use --album to play an album)')
  .option('--album', 'treat the query as an album')
  .action(async (query: string, opts: { album?: boolean }) => {
    try {
      if (opts.album) await playAlbumQuery(query);
      else await playSong(query);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('tui')
  .description('full-screen player with braille artwork and a live audio visualizer')
  .option('--fps <n>', 'frames per second', '30')
  .option('--no-queue', 'hide the queue pane')
  .option(
    '--vis <mode>',
    `visualizer: auto or ${VISUALIZER_CHOICES.filter((id) => id !== 'auto').join(', ')}`,
    'auto',
  )
  .option('--sync', 'force a Chrome download import in the background')
  .option('--no-sync', "don't check for or import Chrome downloads")
  .action(async (opts: { fps: string; queue: boolean; sync?: boolean; vis: string }) => {
    try {
      const fps = Number(opts.fps);
      const visualizer = parseVisualizerChoice(opts.vis);
      if (!visualizer) {
        throw new Error(`unknown visualizer "${opts.vis}" — use ${VISUALIZER_CHOICES.join(', ')}`);
      }
      await runTui(client, {
        fps: Number.isFinite(fps) ? fps : 30,
        showQueue: opts.queue,
        offline: offlineMode(),
        sync: opts.sync,
        visualizer,
      });
    } catch (e) {
      fail(e);
    }
  });

program
  .command('pause')
  .description('pause playback')
  .action(async () => {
    try {
      const before = await client.nowPlaying();
      if (before.playing) await client.pause();
      const np = await client.nowPlaying();
      if (before.playing && np.playing) throw new Error('the player did not pause');
      out(np, `⏸ ${np.title ?? 'nothing playing'}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('resume')
  .description('resume playback')
  .action(async () => {
    try {
      const before = await client.nowPlaying();
      if (!before.playing) await client.play();
      const np = await client.nowPlaying();
      if (before.title && !before.playing && !np.playing) {
        throw new Error(
          'the player did not start; open the player (ytm browser status) and try again',
        );
      }
      out(np, `▶ ${np.title ?? 'nothing playing'}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('stop')
  .description('stop playback and return to the start of the track')
  .action(async () => {
    try {
      await client.pause();
      const seek = await client.seek(0).catch(() => null);
      const np = await client.nowPlaying();
      out(
        { stopped: true, position: seek?.position ?? 0, ...np },
        `⏹ ${np.title ?? 'nothing playing'}${np.title ? ' — stopped' : ''}`,
      );
    } catch (e) {
      fail(e);
    }
  });

program
  .command('toggle')
  .description('toggle play/pause')
  .action(async () => {
    try {
      await client.toggle();
      const np = await client.nowPlaying();
      out(np, `${np.playing ? '▶' : '⏸'} ${np.title ?? 'nothing playing'}`);
    } catch (e) {
      fail(e);
    }
  });

for (const [name, fn, icon] of [
  ['next', () => client.next(), '⏭'],
  ['prev', () => client.previous(), '⏮'],
] as const) {
  program
    .command(name)
    .description(`${name === 'next' ? 'next' : 'previous'} track`)
    .action(async () => {
      try {
        await fn();
        out({ ok: true }, icon);
      } catch (e) {
        fail(e);
      }
    });
}

program
  .command('now')
  .description('show the current track')
  .action(async () => {
    try {
      const np = await client.nowPlaying();
      const level = np.volume == null ? '' : ` • vol ${np.muted ? 'muted' : `${np.volume}%`}`;
      out(
        np,
        np.title
          ? `${np.playing ? '▶' : '⏸'} ${np.title}\n  ${np.byline ?? ''}\n  ${np.time ?? ''}${level}${
              np.liked ? ' • ♥' : ''
            }`
          : 'Nothing playing',
      );
    } catch (e) {
      fail(e);
    }
  });

program
  .command('info [query]')
  .description('who played on a song, when it was recorded, and background notes')
  .option('--video <id>', 'look up this video id instead of searching a name')
  .option('--artist <name>', 'narrow a name search by artist')
  .option('--refresh', 'ignore the cached answer and ask every source again')
  .option('--cached', 'answer from the cache only, without touching the network')
  .option('--no-discogs', 'skip Discogs')
  .option('--no-musicbrainz', 'skip MusicBrainz')
  .action(
    async (
      query: string | undefined,
      opts: {
        video?: string;
        artist?: string;
        refresh?: boolean;
        cached?: boolean;
        discogs?: boolean;
        musicbrainz?: boolean;
      },
    ) => {
      try {
        let title = query;
        let artist = opts.artist;
        let album: string | undefined;
        if (!title && !opts.video) {
          const np = await client.nowPlaying();
          if (!np.title) throw new Error('nothing playing; give a song name or --video');
          title = np.title;
          const parts = (np.byline ?? '')
            .split('•')
            .map((p) => p.trim())
            .filter(Boolean);
          artist ??= parts[0];
          album = parts[1];
        }
        const info = await songInfo(
          { videoId: opts.video, title, artist, album },
          {
            refresh: opts.cached ? false : opts.refresh,
            cacheOnly: opts.cached,
            discogs: opts.discogs,
            musicbrainz: opts.musicbrainz,
          },
        );
        out(info, renderSongInfo(info));
      } catch (e) {
        fail(e);
      }
    },
  );

program
  .command('like')
  .description('like the current track')
  .action(async () => {
    try {
      await client.like(true);
      out({ liked: true }, '♥ liked');
    } catch (e) {
      fail(e);
    }
  });

program
  .command('unlike')
  .description('unlike the current track')
  .action(async () => {
    try {
      await client.like(false);
      out({ liked: false }, '♡ unliked');
    } catch (e) {
      fail(e);
    }
  });

program
  .command('rate [value]')
  .description('get or set playback speed: 1.25, 125%, up, down, reset')
  .action(async (value?: string) => {
    try {
      const current = (await client.playbackRate()) ?? null;
      if (value == null) {
        out({ rate: current }, `speed ${current == null ? '?' : Math.round(current * 100) + '%'}`);
        return;
      }
      const token = value.trim().toLowerCase();
      let next: number;
      if (token === 'up') next = stepRate(current ?? 1, -1);
      else if (token === 'down') next = stepRate(current ?? 1, 1);
      else if (token === 'reset') next = 1;
      else {
        const n = Number(token.replace(/%$/, ''));
        if (!Number.isFinite(n) || n <= 0)
          throw new Error(`Invalid rate "${value}": use 0.5, 125% or up/down`);
        next = token.endsWith('%') || n > 4 ? n / 100 : n;
      }
      const rate = await client.setPlaybackRate(next);
      out({ rate }, `speed ${rate == null ? '?' : Math.round(rate * 100) + '%'}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('shuffle [state]')
  .description('shuffle on/off')
  .action(async (state?: string) => {
    try {
      const on = state !== 'off';
      await client.shuffle(on);
      out({ shuffle: on }, `shuffle ${on ? 'on' : 'off'}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('repeat <mode>')
  .description('repeat mode: off | all | one')
  .action(async (mode: string) => {
    try {
      const m = ['off', 'all', 'one'].includes(mode) ? mode : 'all';
      const res = await client.repeat(m as 'off' | 'all' | 'one');
      out({ mode: res }, `repeat: ${res}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('loop [action] [start] [end]')
  .description('A–B section loop: status (default), mark, set <start> <end>, clear')
  .action(async (action = 'status', start?: string, end?: string) => {
    try {
      let state: LoopState & { t?: number | null };
      if (action === 'status') state = await client.loop();
      else if (action === 'clear' || action === 'off') state = await client.loop(NO_LOOP);
      else if (action === 'mark') {
        const cur = await client.loop();
        if (cur.t == null) throw new Error('Nothing playing to loop');
        const res = markLoop(cur, cur.t, cur.currentVideoId);
        state = await client.loop(res.state);
        if (res.seekTo != null) await client.seek(res.seekTo);
      } else if (action === 'set') {
        if (!start || !end) throw new Error('Usage: ytm loop set <start> <end>  (e.g. 1:00 1:30)');
        const np = await client.nowPlaying();
        const cur = await client.loop();
        const a = parseSeek(start, np.elapsed ?? 0, np.duration ?? null);
        const b = parseSeek(end, np.elapsed ?? 0, np.duration ?? null);
        state = await client.loop(loopBetween(a, b, cur.currentVideoId));
        await client.seek(state.a!);
      } else throw new Error(`Unknown loop action "${action}" (use status, mark, set, clear)`);
      const phase = loopPhase(state);
      out({ phase, start: state.a, end: state.b, videoId: state.videoId }, `🔁 ${loopText(state)}`);
    } catch (e) {
      fail(e);
    }
  });

program
  .command('seek <position>')
  .description('jump to a position: seconds, m:ss, h:mm:ss, +15, -15 or 50%')
  .action(async (position: string) => {
    try {
      // Only relative and percentage forms need the current position.
      const token = position.trim();
      const needsContext = /^[+-]/.test(token) || token.endsWith('%');
      const np = needsContext ? await client.nowPlaying() : null;
      const target = parseSeek(position, np?.elapsed ?? 0, np?.duration ?? null);
      const res = await client.seek(target);
      out(
        { ...res, target },
        `⏩ ${clock(res.position)}${res.duration ? ` / ${clock(res.duration)}` : ''}${
          res.playing ? '' : ' (paused)'
        }`,
      );
    } catch (e) {
      fail(e);
    }
  });

/** The speeds the Vidami cycles through. */
const SPEEDS = [1, 0.75, 0.5, 0.35, 0.2];

/** Next speed in the Vidami order; dir 1 is slower, -1 is faster. */
function stepRate(current: number, dir: 1 | -1): number {
  const found = SPEEDS.findIndex((s) => Math.abs(s - current) < 0.02);
  const from = found === -1 ? 0 : found;
  return SPEEDS[(from + dir + SPEEDS.length) % SPEEDS.length];
}

// ---------------------------------------------------------------- pedal
const loopText = (l: LoopState) => {
  if (l.a == null) return 'loop off';
  return l.b == null
    ? `loop start ${clock(l.a)} (tap again for the end)`
    : `loop ${clock(l.a)} → ${clock(l.b)}`;
};

/** Run one pedal action; returns a short note for the log, if any. */
async function runPedalAction(action: PedalAction): Promise<string | void> {
  switch (action) {
    case 'toggle':
      await client.toggle();
      break;
    case 'play':
      await client.play();
      break;
    case 'pause':
      await client.pause();
      break;
    case 'next':
      await client.next();
      break;
    case 'prev':
      await client.previous();
      break;
    case 'like':
      await client.like(true);
      break;
    case 'unlike':
      await client.like(false);
      break;
    case 'seek_forward':
    case 'seek_back':
    case 'seek_forward_far':
    case 'seek_back_far': {
      const step = { seek_forward: 5, seek_back: -5, seek_forward_far: 15, seek_back_far: -15 }[
        action
      ];
      const np = await client.nowPlaying();
      const raw = Math.max(0, (np.elapsed ?? 0) + step);
      await client.seek(np.duration ? Math.min(raw, np.duration - 1) : raw);
      break;
    }
    case 'restart': {
      // With a loop set, "the start" is the start of the loop.
      const l = await client.loop();
      const target = l.a != null && l.b != null ? l.a : 0;
      await client.seek(target);
      return target ? `to loop start ${clock(target)}` : undefined;
    }
    case 'speed_down':
    case 'speed_up': {
      const rate = stepRate((await client.playbackRate()) ?? 1, action === 'speed_down' ? 1 : -1);
      await client.setPlaybackRate(rate);
      return `${Math.round(rate * 100)}%`;
    }
    case 'speed_reset':
      await client.setPlaybackRate(1);
      return '100%';
    case 'play_normal':
      // Holding Play/Pause on the pedal clears speed and loop settings.
      await client.setPlaybackRate(1);
      await client.loop(NO_LOOP);
      await client.play();
      return 'speed 100%, loop off';
    case 'repeat_one':
      await client.repeat('one');
      break;
    case 'repeat_off':
      await client.repeat('off');
      break;
    case 'repeat_toggle': {
      const on = (await client.repeatMode()) === 'one';
      await client.repeat(on ? 'off' : 'one');
      return on ? 'repeat off' : 'repeat track';
    }
    case 'loop': {
      const cur = await client.loop();
      if (cur.t == null) throw new Error('nothing playing to loop');
      const res = markLoop(cur, cur.t, cur.currentVideoId);
      await client.loop(res.state);
      if (res.seekTo != null) await client.seek(res.seekTo);
      return res.did === 'ignored' ? 'too short — tap again further on' : loopText(res.state);
    }
    case 'loop_clear':
      await client.loop(NO_LOOP);
      return 'loop off';
  }
}

program
  .command('listen')
  .description('drive playback from a Bluetooth foot pedal (e.g. Vidami Blue)')
  .option('--device <name>', 'HID product name to match', 'Vidami')
  .option('--preset <name>', 'pedal chord set: ctrl (default) or shift', 'ctrl')
  .option('--map <pairs>', 'chord=action pairs, comma separated')
  .option('--learn', 'print each pedal chord instead of acting on it')
  .option('--calibrate', 'guided capture: shows the pedal and which switch to tap or hold')
  .option('--no-remap', 'leave the pedal chords visible to other apps')
  .action(
    async (opts: {
      device: string;
      preset: string;
      map?: string;
      learn?: boolean;
      calibrate?: boolean;
      remap: boolean;
    }) => {
      if (opts.calibrate) {
        const helper = findHelper();
        if (!helper) {
          return fail(new Error(pedalHint()));
        }
        const results = await runCalibration({ helper, device: opts.device });
        if (!results) return log('calibration cancelled; nothing saved');
        const path = saveCalibration(results, opts.device);
        const rows = results.map((r) => {
          const s = summarise(r);
          const what = r.skipped ? 'skipped' : s.chords.join('  ') || 'nothing received';
          const extra = s.repeats ? ` (${s.repeats} repeats, down ${s.downMs} ms)` : '';
          return `${r.title.padEnd(38)} ${what}${extra}`;
        });
        const map = suggestedMap(results);
        out(
          { path, summary: results.map(summarise), suggestedMap: map },
          [...rows, '', `saved: ${path}`, map ? `try:   ytm listen --map "${map}"` : ''].join('\n'),
        );
        return;
      }
      let map: Record<string, PedalAction>;
      try {
        const base = opts.preset === 'shift' ? DEFAULT_MAP_SHIFT : DEFAULT_MAP;
        map = parseMap(opts.map ?? '', base);
      } catch (e) {
        return fail(e);
      }
      if (!findHelper()) {
        return fail(new Error(pedalHint()));
      }

      // Chords such as ctrl+p would reach the frontmost app too; remap this
      // device's keys to unused function keys so only we react to them.
      const remapped: string[] = [];
      const remap = (product: string) => {
        if (!opts.remap) return;
        try {
          const res = applyRemap(product, Object.keys(map));
          if (!remapped.includes(product)) remapped.push(product);
          if (res.skipped.length) log(`  no HID usage for ${res.skipped.join(', ')}`);
        } catch (e) {
          log(`remap failed for ${product}: ${e instanceof Error ? e.message : String(e)}`);
        }
      };
      const unremap = () => {
        for (const product of remapped.splice(0)) {
          try {
            clearRemap(product);
          } catch {
            /* device may already be gone */
          }
        }
      };
      process.on('exit', unremap);
      for (const device of await listPedals(opts.device)) remap(device);

      // Palm the pedal repeatedly and the commands queue up in order.
      let chain: Promise<unknown> = Promise.resolve();
      const child = watchPedal({
        device: opts.device,
        onEvent: (event) => {
          if (event.event === 'connect') {
            remap(event.device);
            return log(`connected: ${event.device}`);
          }
          if (event.event === 'disconnect') return log(`disconnected: ${event.device}`);
          if (event.event !== 'press') return;
          const action = map[event.chord];
          if (opts.learn || !action) {
            if (!isText())
              console.log(JSON.stringify({ chord: event.chord, action: action ?? null }));
            else
              log(
                `${event.chord}  ${
                  action ? `→ ${action}` : `(unmapped — try --map "${event.chord}=toggle")`
                }`,
              );
            return;
          }
          chain = chain.then(async () => {
            try {
              const note = await runPedalAction(action);
              if (!isText())
                console.log(JSON.stringify({ chord: event.chord, action, note: note ?? null }));
              else log(`${event.chord} → ${action}${note ? `  (${note})` : ''}`);
            } catch (e) {
              console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
            }
          });
        },
        onError: (message) => log(message),
        onExit: (code) => {
          if (code) fail(new Error(`hid-listen exited with code ${code}`));
        },
      });

      const stop = async () => {
        child.kill();
        unremap();
        await client.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);

      const chords = Object.entries(map)
        .map(([chord, action]) => `${chord}=${action}`)
        .join(', ');
      log(`listening for "${opts.device}" — Ctrl+C to stop`);
      log(`  map: ${chords}`);
      log(`  remap: ${opts.remap ? 'pedal keys are silenced for other apps' : 'off'}`);
      log('  allow Input Monitoring for your terminal in System Settings > Privacy & Security');
    },
  );

// ---------------------------------------------------------------- library
program
  .command('search <query>')
  .description('search YouTube Music')
  .option('--kind <kind>', 'songs | albums', 'songs')
  .option('--limit <n>', 'max results', '10')
  .action(async (query: string, opts: { kind: string; limit: string }) => {
    try {
      const limit = Number(opts.limit);
      if (opts.kind === 'albums') {
        let albums = await searchAlbums(query, limit);
        if (offlineMode()) albums = await downloadedAlbums(albums, await offlineIndex(true));
        out(albums, albums.map((a) => `${a.title} — ${a.artist ?? ''}`).join('\n'));
      } else {
        let songs = await searchSongs(query, limit);
        if (offlineMode()) {
          const idx = await offlineIndex();
          songs = songs.filter((s) => idx.tracks.has(s.videoId));
        }
        out(songs, songs.map((s) => `${s.title} — ${s.artist}`).join('\n'));
      }
    } catch (e) {
      fail(e);
    }
  });

const library = program.command('library').description('library commands');
library
  .command('albums')
  .description('list library albums')
  .action(async () => {
    try {
      let albums = await libraryAlbums();
      if (offlineMode()) albums = await downloadedAlbums(albums, await offlineIndex(true));
      out(
        albums,
        albums.map((a) => `${a.title} — ${a.artist}${a.year ? ` (${a.year})` : ''}`).join('\n'),
      );
    } catch (e) {
      fail(e);
    }
  });

const album = program.command('album').description('album commands');
album
  .command('play <name>')
  .description('play a library album')
  .action(async (name: string) => {
    try {
      await playAlbumQuery(name);
    } catch (e) {
      fail(e);
    }
  });
album
  .command('tracks <name>')
  .description('list album tracks')
  .action(async (name: string) => {
    try {
      const a = await findLibraryAlbum(name);
      if (!a) throw new Error(`Album not in library: ${name}`);
      let tracks = await albumTracks(a.browseId);
      if (offlineMode()) {
        const idx = await offlineIndex();
        const pid = await albumPlaylistId(a.browseId);
        if (!pid || !idx.albums.has(pid)) throw notDownloaded(`Album "${a.title}"`);
        tracks = tracks.filter((t) => idx.tracks.has(t.videoId));
      }
      out({ album: a, tracks }, tracks.map((t) => `${t.title} — ${t.artist}`).join('\n'));
    } catch (e) {
      fail(e);
    }
  });
album
  .command('state <name>')
  .description('check whether an album is downloaded')
  .action(async (name: string) => {
    try {
      const res = await client.albumDownloadState(name);
      out(res, `${name}: ${res.state ?? res.action}`);
    } catch (e) {
      fail(e);
    }
  });
album
  .command('download <name>')
  .description('download an album to the offline library')
  .action(async (name: string) => {
    try {
      const res = await client.setAlbumDownload(name, true);
      out(res, `${name}: ${res.action}`);
    } catch (e) {
      fail(e);
    }
  });
album
  .command('remove <name>')
  .description('remove an album from the offline library')
  .action(async (name: string) => {
    try {
      const res = await client.setAlbumDownload(name, false);
      out(res, `${name}: ${res.action}`);
    } catch (e) {
      fail(e);
    }
  });

const playlist = program.command('playlist').description('playlist commands');
playlist
  .command('list')
  .description('list library playlists')
  .action(async () => {
    try {
      let pls = await libraryPlaylists();
      if (offlineMode()) {
        const idx = await offlineIndex(true);
        pls = pls.filter((p) => idx.albums.has(p.playlistId) || titleMatches(idx, p.title));
      }
      out(pls, pls.map((p) => `${p.title} (${p.playlistId})`).join('\n'));
    } catch (e) {
      fail(e);
    }
  });
playlist
  .command('play <name>')
  .description('play a library playlist')
  .action(async (name: string) => {
    try {
      const p = await findPlaylist(name);
      if (!p) throw new Error(`Playlist not found: ${name}`);
      if (offlineMode()) {
        const idx = await offlineIndex(true);
        if (!idx.albums.has(p.playlistId)) throw notDownloaded(`Playlist "${p.title}"`);
      }
      const state = await client.playPlaylist(p.playlistId);
      out({ playlist: p, state }, `▶ Playlist: ${p.title}`);
    } catch (e) {
      fail(e);
    }
  });
playlist
  .command('tracks <name>')
  .description('list playlist tracks')
  .action(async (name: string) => {
    try {
      const p = await findPlaylist(name);
      if (!p) throw new Error(`Playlist not found: ${name}`);
      let tracks = await playlistTracks(p.playlistId);
      if (offlineMode()) {
        const idx = await offlineIndex();
        if (!idx.albums.has(p.playlistId)) throw notDownloaded(`Playlist "${p.title}"`);
        tracks = tracks.filter((t) => idx.tracks.has(t.videoId));
      }
      out({ playlist: p, tracks }, tracks.map((t) => `${t.title} — ${t.artist}`).join('\n'));
    } catch (e) {
      fail(e);
    }
  });

// ---------------------------------------------------------------- downloads
const queue = program.command('queue').description('player queue');
queue
  .command('list')
  .description('show the player queue')
  .action(async () => {
    try {
      const items = await client.queueItems();
      out(
        items,
        items.length
          ? items
              .map(
                (i) =>
                  `${i.current ? '▶' : ' '} ${String(i.index + 1).padStart(2)}. ${i.title} — ${i.byline}${
                    i.length ? ` (${i.length})` : ''
                  }`,
              )
              .join('\n')
          : 'queue is empty',
      );
    } catch (e) {
      fail(e);
    }
  });
queue
  .command('add <query>')
  .description('add a song to the end of the queue')
  .action(async (query: string) => {
    try {
      const songs = await searchSongs(query, 5);
      if (!songs.length) throw new Error(`No songs found for "${query}"`);
      const pick = offlineMode() ? downloadedSong(songs, await offlineIndex()) : songs[0];
      if (!pick) throw notDownloaded(`"${query}"`);
      await client.searchPage(`${pick.title} ${pick.artist}`);
      const res = await client.queueAddRow('ytmusic-responsive-list-item-renderer', {
        title: pick.title,
        artist: pick.artist,
      });
      if (!res.added) {
        throw new Error('Could not add that item to the queue (menu item not found)');
      }
      const size = await client.queueSize();
      out(
        { queued: pick, queue: size },
        `＋ queued ${pick.title} — ${pick.artist} (queue: ${size})`,
      );
    } catch (e) {
      fail(e);
    }
  });

const download = program.command('download').description('download commands');
download
  .command('missing')
  .description('queue every library album that is not downloaded')
  .option('--dry-run', 'show what would be done')
  .option('--limit <n>', 'only process the first N albums', '0')
  .action(async (opts: { dryRun?: boolean; limit: string }) => {
    try {
      const albums = await libraryAlbums();
      const limit = Number(opts.limit);
      const batch = limit > 0 ? albums.slice(0, limit) : albums;
      if (opts.dryRun) {
        out(
          { total: albums.length, batch: batch.length, dryRun: true },
          `Would check ${batch.length} of ${albums.length} albums`,
        );
        return;
      }
      const stats = await client.downloadAllMissing(batch, (n, total, title, action) => {
        if (n % 10 === 0 || action !== 'already_downloaded')
          log(`${n}/${total} ${action} ${title}`);
      });
      out(
        stats,
        `downloaded ${stats.downloaded}, already ${stats.already}, failed ${stats.failed}`,
      );
    } catch (e) {
      fail(e);
    }
  });
download
  .command('status')
  .description('show the client download queue')
  .action(async () => {
    try {
      const progress = await client.downloadProgress();
      out({ progress }, progress ?? 'no active downloads');
    } catch (e) {
      fail(e);
    }
  });

download
  .command('song <query>')
  .description('download one song into the player profile')
  .action(async (query: string) => {
    try {
      const songs = await searchSongs(query, 5);
      if (!songs.length) throw new Error(`No songs found for "${query}"`);
      const pick = songs[0];
      const res = await downloadTarget(
        client,
        {
          kind: 'song',
          videoId: pick.videoId,
          title: pick.title,
          artist: pick.artist,
        },
        { onProgress: (state) => log(state) },
      );
      if (!res.ok) throw new Error(res.message);
      const matched =
        res.videoId && res.videoId !== pick.videoId ? ` (matched version ${res.videoId})` : '';
      out(
        {
          downloaded: pick,
          action: res.action,
          videoId: res.videoId ?? pick.videoId,
          playlistId: res.playlistId ?? null,
        },
        `${res.action === 'already_downloaded' ? 'already downloaded' : 'downloaded'} ${
          pick.title
        } — ${pick.artist}${matched}`,
      );
    } catch (e) {
      fail(e);
    }
  });

download
  .command('album <query>')
  .description('download an album into the player profile')
  .action(async (query: string) => {
    try {
      const albums = await searchAlbums(query, 5);
      if (!albums.length) throw new Error(`No albums found for "${query}"`);
      const pick = albums[0];
      const res = await downloadTarget(
        client,
        {
          kind: 'album',
          browseId: pick.browseId,
          title: pick.title,
          artist: pick.artist,
        },
        { onProgress: (state) => log(state) },
      );
      if (!res.ok) throw new Error(res.message);
      out(
        { downloaded: pick, action: res.action, playlistId: res.playlistId ?? null },
        `${res.action === 'already_downloaded' ? 'already downloaded' : 'downloaded'} ${
          pick.title
        } — ${pick.artist}`,
      );
    } catch (e) {
      fail(e);
    }
  });

download
  .command('playlist <query>')
  .description('download a playlist into the player profile')
  .action(async (query: string) => {
    try {
      const playlists = await searchPlaylists(query, 5);
      if (!playlists.length) throw new Error(`No playlists found for "${query}"`);
      const pick = playlists[0];
      const res = await downloadTarget(
        client,
        {
          kind: 'playlist',
          playlistId: pick.playlistId,
          title: pick.title,
          artist: pick.subtitle,
        },
        { onProgress: (state) => log(state) },
      );
      if (!res.ok) throw new Error(res.message);
      out(
        { downloaded: pick, action: res.action, playlistId: res.playlistId ?? null },
        `${res.action === 'already_downloaded' ? 'already downloaded' : 'downloaded'} ${
          pick.title
        }`,
      );
    } catch (e) {
      fail(e);
    }
  });

program
  .command('downloads')
  .description('list albums and tracks downloaded for offline use (this device/profile) as JSON')
  .option('--ids', 'list stored IDs only; skip the downloads views')
  .option('--albums', 'albums only')
  .option('--tracks', 'tracks only')
  .option('--source <where>', 'player, chrome-profile, or auto', 'auto')
  .option('--profile <dir>', 'Chrome profile directory to read')
  .action(
    async (opts: {
      ids?: boolean;
      albums?: boolean;
      tracks?: boolean;
      source: string;
      profile?: string;
    }) => {
      try {
        const source = opts.source === 'chrome' ? 'chrome-profile' : opts.source;
        if (!['auto', 'player', 'chrome-profile'].includes(source)) {
          throw new Error(`invalid source "${opts.source}": use player, chrome-profile or auto`);
        }
        const onlyAlbums = Boolean(opts.albums) && !opts.tracks;
        const onlyTracks = Boolean(opts.tracks) && !opts.albums;
        const report = await listOffline(client, {
          names: !opts.ids,
          albums: !onlyTracks,
          tracks: !onlyAlbums,
          source: source as 'auto' | 'player' | 'chrome-profile',
          profile: opts.profile,
        });
        if (!report.counts.albums && !report.counts.tracks) {
          log('No downloads found in the player profile or the Chrome profile.');
        }
        const json = reportJson(report);
        const inspected = await inspectDownloads({ chromeProfile: opts.profile }).catch(() => null);
        if (inspected && inspected.inventory.status !== 'ok') {
          json.inventory = inspected.inventory;
          if (inspected.inventory.summary) log(inspected.inventory.summary);
          for (const step of inspected.inventory.guidance) log(`  - ${step}`);
        }
        console.log(JSON.stringify(json, null, 2));
      } catch (e) {
        fail(e);
      }
    },
  );

program
  .command('sync')
  .description('keep the player and Chrome download stores in step')
  .option('--auto', 'import only; never push (the TUI startup check)')
  .option('--to-chrome', 'push player-only downloads into Chrome (Chrome must be quit)')
  .option('--pull-only', "only import Chrome's downloads; never push")
  .option('--force', 'allow an import that drops player-only downloads')
  .option('--status', 'show both stores and what each is missing, without changing them')
  .option('--only <key>', 'push one target key, such as song:<id> or album:<id>')
  .option('--limit <n>', 'push at most N items', '0')
  .action(
    async (opts: {
      auto?: boolean;
      toChrome?: boolean;
      pullOnly?: boolean;
      force?: boolean;
      status?: boolean;
      only?: string;
      limit: string;
    }) => {
      try {
        if (opts.status) {
          const inspected = await inspectDownloads();
          const diff = inspected.diff;
          const chromeRunning = inspected.chromeRunning;
          const lines = syncStatusLines({
            player: { tracks: diff.player.tracks.length, albums: diff.player.albums.length },
            chrome: { tracks: diff.chrome.tracks.length, albums: diff.chrome.albums.length },
            playerOnly: {
              tracks: diff.playerOnly.tracks.length,
              albums: diff.playerOnly.albums.length,
            },
            chromeOnly: {
              tracks: diff.chromeOnly.tracks.length,
              albums: diff.chromeOnly.albums.length,
            },
            chromeRunning,
            inventory: inspected.inventory,
          });
          out({ ...diff, chromeRunning, inventory: inspected.inventory }, lines.join('\n'));
          return;
        }

        const res = await syncChromeDownloads({
          check: opts.auto,
          toChrome: opts.toChrome,
          pullOnly: opts.pullOnly,
          force: opts.force,
          only: opts.only,
          limit: Number(opts.limit) || 0,
          onPushProgress: (() => {
            let last = -1;
            return (done: number, total: number, item: string) => {
              if (done === last) return;
              last = done;
              log(`copying ${done + 1}/${total}: ${item}`);
            };
          })(),
        });
        const lines: string[] = [];
        if (res.pulled) {
          lines.push(
            `synced ${res.tracks} downloaded track${res.tracks === 1 ? '' : 's'} and ${
              res.albums
            } album${res.albums === 1 ? '' : 's'} from Chrome`,
          );
        }
        if (res.pushed && (res.pushed.tracks || res.pushed.albums)) {
          lines.push(
            `copied ${res.pushed.tracks} track${res.pushed.tracks === 1 ? '' : 's'} and ${
              res.pushed.albums
            } album${res.pushed.albums === 1 ? '' : 's'} to Chrome`,
          );
        }
        if (res.pending) {
          lines.push(
            `${res.pending} download${res.pending === 1 ? '' : 's'} still only in the player` +
              (res.chromeRunning
                ? ' — quit Chrome and run ytm sync --to-chrome'
                : ' — rerun ytm sync --to-chrome'),
          );
        }
        if (res.failed) {
          lines.push(`${res.failed} download${res.failed === 1 ? '' : 's'} could not be copied`);
        }
        if (res.chromeOnly) {
          lines.push(
            `${res.chromeOnly} download${res.chromeOnly === 1 ? '' : 's'} still only in Chrome — run ytm sync`,
          );
        }
        if (res.backupPaths?.length) {
          lines.push(`backups kept (could not clean): ${res.backupPaths.join(', ')}`);
        }
        if (res.inventory && res.inventory.status !== 'ok') {
          if (res.inventory.summary) lines.unshift(res.inventory.summary);
          if (res.blocked) {
            lines.push('sync refused to replace stores because the download inventory looks lost');
          }
          if (res.inventory.guidance.length) {
            lines.push('', 'Recovery (non-destructive):');
            for (const step of res.inventory.guidance) lines.push(`  - ${step}`);
          }
        }
        if (!lines.length) lines.push('downloads are already up to date');
        out(res, lines.join('\n'));
      } catch (e) {
        fail(e);
      }
    },
  );

// ---------------------------------------------------------------- browser
const browser = program.command('browser').description('headless player lifecycle');
browser
  .command('start')
  .description('launch the headless player and sign it in')
  .action(async () => {
    try {
      const status = await startHeadless();
      out(
        status,
        `headless player ready on port ${status.port}\n  profile: ${status.profile}\n  signed in: ${status.signedIn}`,
      );
    } catch (e) {
      fail(e);
    }
  });
browser
  .command('login')
  .description('open a window on the private player profile so you can sign in once')
  .option('--timeout <minutes>', 'give up after N minutes', '10')
  .action(async (opts: { timeout: string }) => {
    try {
      log('opening Chrome with the ytm profile…');
      log('sign in at music.youtube.com; the window closes once you are signed in');
      const res = await loginHeadless(Number(opts.timeout) * 60000);
      out(
        res,
        res.signedIn
          ? 'signed in — the private player keeps its own session from now on'
          : 'gave up waiting; the window is still open, sign in and run this again',
      );
    } catch (e) {
      fail(e);
    }
  });
browser
  .command('stop')
  .description('quit the headless player')
  .action(async () => {
    try {
      const stopped = await stopHeadless();
      out({ stopped }, stopped ? 'headless player stopped' : 'headless player was not running');
    } catch (e) {
      fail(e);
    }
  });
browser
  .command('status')
  .description('show the headless player state')
  .action(async () => {
    try {
      const status = await headlessStatus();
      out(
        status,
        status.running
          ? `running on port ${status.port}\n  browser: ${status.browser}\n  page: ${status.page ?? '(none)'}\n  signed in: ${status.signedIn}`
          : `not running (port ${HEADLESS_PORT}, profile ${HEADLESS_PROFILE})`,
      );
    } catch (e) {
      fail(e);
    }
  });

// ---------------------------------------------------------------- doctor
program
  .command('doctor')
  .description('check the player, session cookies and API')
  .action(async () => {
    const report: Record<string, unknown> = { backend: client.backend };
    report.player = await headlessStatus().catch((e) => ({
      error: e instanceof Error ? e.message : String(e),
    }));
    try {
      const cookies = readChromeCookies();
      report.cookies = {
        count: cookies.length,
        session: cookies.some((c) => c.name === 'SAPISID' || c.name === '__Secure-3PAPISID'),
      };
    } catch (e) {
      report.cookies = { error: e instanceof Error ? e.message : String(e) };
    }
    const helper = findHelper();
    report.pedal = helper
      ? { helper, devices: await listPedals() }
      : { helper: null, devices: [], hint: pedalHint() };
    try {
      report.account = await accountName();
      report.albums = (await libraryAlbums()).length;
    } catch (e) {
      report.api = { error: e instanceof Error ? e.message : String(e) };
    }
    try {
      const inspected = await inspectDownloads();
      if (inspected.inventory.status !== 'ok') report.inventory = inspected.inventory;
    } catch {
      /* diagnostics stay best-effort */
    }
    if ((report.player as { running?: boolean })?.running) {
      try {
        const idx = await loadOfflineIndex(client);
        report.downloads = { albums: idx.albums.size, tracks: idx.tracks.size };
      } catch (e) {
        report.downloads = { error: e instanceof Error ? e.message : String(e) };
      }
      try {
        report.playback = await client.nowPlaying();
      } catch (e) {
        report.playback = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    out(report, JSON.stringify(report, null, 2));
  });

program
  .parseAsync()
  .then(() => client.close())
  .catch(async (e) => {
    await client.close();
    fail(e);
  });
