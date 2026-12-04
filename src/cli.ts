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
  searchSongs,
} from './api.js';
import { readChromeCookies } from './chrome-cookies.js';
import {
  HEADLESS_PORT,
  HEADLESS_PROFILE,
  headlessStatus,
  startHeadless,
  stopHeadless,
} from './cdp.js';
import { Client, type Backend } from './client.js';
import { parseSeek } from './time.js';

function backendFromArgv(): Backend {
  const argv = process.argv.slice(2);
  if (argv.includes('--tab')) return 'tab';
  if (argv.includes('--headless')) return 'headless';
  return process.env.YTM_BACKEND === 'tab' ? 'tab' : 'headless';
}

const program = new Command();
const client = new Client(backendFromArgv());

program
  .name('ytm')
  .description('Control the signed-in YouTube Music client from the terminal')
  .version('1.5.0')
  .option('--json', 'machine-readable output')
  .option('--headless', 'drive a private headless Chrome (default)')
  .option('--tab', 'drive the YouTube Music tab in your running Chrome')
  .showHelpAfterError();

const isJson = () => Boolean(program.opts().json);
const out = (data: unknown, human: string) => {
  if (isJson()) console.log(JSON.stringify(data, null, 2));
  else console.log(human);
};
const log = (msg: string) => {
  if (!isJson()) console.error(msg);
};
const fail = (e: unknown): never => {
  console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
};

const clock = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;

async function playSong(query: string) {
  const songs = await searchSongs(query, 5);
  if (!songs.length) throw new Error(`No songs found for "${query}"`);
  const pick = songs[0];
  const state = await client.playVideo(pick.videoId);
  out({ played: pick, state }, `▶ ${pick.title} — ${pick.artist}`);
}

async function playAlbumQuery(query: string) {
  const lib = await findLibraryAlbum(query);
  if (lib) {
    const pid = await albumPlaylistId(lib.browseId);
    if (!pid) throw new Error(`No playlist id for album "${lib.title}"`);
    const state = await client.playPlaylist(pid);
    return out({ album: lib, state }, `▶ Album: ${lib.title} — ${lib.artist}`);
  }
  const albums = await searchAlbums(query, 5);
  if (!albums.length) throw new Error(`No albums found for "${query}"`);
  const pick = albums[0];
  const pid = await albumPlaylistId(pick.browseId);
  if (!pid) throw new Error(`No playlist id for album "${pick.title}"`);
  const state = await client.playPlaylist(pid);
  out({ album: pick, state }, `▶ Album: ${pick.title} — ${pick.artist}`);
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

program.command('pause').description('pause playback').action(async () => {
  try {
    await client.pause();
    const np = await client.nowPlaying();
    out(np, `⏸ ${np.title ?? 'nothing playing'}`);
  } catch (e) {
    fail(e);
  }
});

program.command('resume').description('resume playback').action(async () => {
  try {
    await client.play();
    const np = await client.nowPlaying();
    out(np, `▶ ${np.title ?? 'nothing playing'}`);
  } catch (e) {
    fail(e);
  }
});

program.command('toggle').description('toggle play/pause').action(async () => {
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

program.command('now').description('show the current track').action(async () => {
  try {
    const np = await client.nowPlaying();
    const level =
      np.volume == null ? '' : ` • vol ${np.muted ? 'muted' : `${np.volume}%`}`;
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

program.command('like').description('like the current track').action(async () => {
  try {
    await client.like(true);
    out({ liked: true }, '♥ liked');
  } catch (e) {
    fail(e);
  }
});

program.command('unlike').description('unlike the current track').action(async () => {
  try {
    await client.like(false);
    out({ liked: false }, '♡ unliked');
  } catch (e) {
    fail(e);
  }
});

program.command('mute').description('mute the player').action(async () => {
  try {
    await client.mute(true);
    out({ muted: true }, '🔇 muted');
  } catch (e) {
    fail(e);
  }
});

program.command('unmute').description('unmute the player').action(async () => {
  try {
    await client.mute(false);
    out({ muted: false }, '🔊 unmuted');
  } catch (e) {
    fail(e);
  }
});

program
  .command('volume [level]')
  .description('get or set volume: 0-100, +10, -10, up, down')
  .action(async (level?: string) => {
    try {
      const current = await client.volumeState();
      if (level == null) {
        out(current, `volume ${current.volume ?? '?'}%${current.muted ? ' (muted)' : ''}`);
        return;
      }
      const cur = current.volume ?? 100;
      const token = level.trim().toLowerCase();
      let next: number;
      if (token === 'up') next = cur + 10;
      else if (token === 'down') next = cur - 10;
      else if (/^[+-]\d+$/.test(token)) next = cur + Number(token);
      else if (/^\d+$/.test(token)) next = Number(token);
      else throw new Error(`Invalid volume "${level}": use 0-100, +N, -N, up or down`);
      const res = await client.setVolume(next);
      out(res, `volume ${res.volume}%${res.muted ? ' (muted)' : ''}`);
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
        const albums = await searchAlbums(query, limit);
        out(albums, albums.map((a) => `${a.title} — ${a.artist ?? ''}`).join('\n'));
      } else {
        const songs = await searchSongs(query, limit);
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
      const albums = await libraryAlbums();
      out(albums, albums.map((a) => `${a.title} — ${a.artist}${a.year ? ` (${a.year})` : ''}`).join('\n'));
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
      const tracks = await albumTracks(a.browseId);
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
      const pls = await libraryPlaylists();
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
      const tracks = await playlistTracks(p.playlistId);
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
      const pick = songs[0];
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
        out({ total: albums.length, batch: batch.length, dryRun: true }, `Would check ${batch.length} of ${albums.length} albums`);
        return;
      }
      const stats = await client.downloadAllMissing(batch, (n, total, title, action) => {
        if (n % 10 === 0 || action !== 'already_downloaded') log(`${n}/${total} ${action} ${title}`);
      });
      out(stats, `downloaded ${stats.downloaded}, already ${stats.already}, failed ${stats.failed}`);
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
  .description('check the player backend, session cookies and API')
  .action(async () => {
    const report: Record<string, unknown> = { backend: client.backend };
    if (client.backend === 'headless') {
      report.player = await headlessStatus().catch((e) => ({
        error: e instanceof Error ? e.message : String(e),
      }));
    } else {
      try {
        report.player = await client.tab.js('({url:location.href, ready:document.readyState})');
      } catch (e) {
        report.player = { error: e instanceof Error ? e.message : String(e) };
      }
    }
    try {
      const cookies = readChromeCookies();
      report.cookies = {
        count: cookies.length,
        session: cookies.some((c) => c.name === 'SAPISID' || c.name === '__Secure-3PAPISID'),
      };
    } catch (e) {
      report.cookies = { error: e instanceof Error ? e.message : String(e) };
    }
    try {
      report.account = await accountName();
      report.albums = (await libraryAlbums()).length;
    } catch (e) {
      report.api = { error: e instanceof Error ? e.message : String(e) };
    }
    if (client.backend === 'tab' || (report.player as { running?: boolean })?.running) {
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
