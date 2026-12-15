# youtube-music-cli

`ytm` is a TypeScript CLI that controls the YouTube Music client signed in to
your Chrome profile: playback, library, playlists, search, and the offline
downloads library.

This file is the agent-facing entry point (`AGENTS.md`). The full portable skill
is at `skills/youtube-music/SKILL.md` (Agent Skills format: `name` +
`description` frontmatter and Markdown body).

## Player

`ytm` runs one private, windowless Chrome and drives it over the DevTools
protocol. It keeps its own persistent profile
(`~/Library/Application Support/ytm/headless` on macOS,
`$XDG_STATE_HOME/ytm/headless` on Linux), imports your Chrome cookies on first
use, and needs no tab or window of yours. The browser stays alive between
commands, so audio keeps playing after the CLI exits. `--headless` is accepted
for compatibility; there is no tab backend. `YTM_CHROME` and
`YTM_CHROME_ARGS` override the executable and wrapper arguments,
`YTM_CHROME_PROFILE` the Chrome profile.

Search and library reads use the YouTube API and the decrypted Chrome cookies, so
they work without any browser.

## Ground rules

- Run `ytm doctor` first if anything fails. It reports the player state, cookies,
  API access and current playback.
- Every command prints structured JSON by default; add `--text` for
  human-readable output.
- Quote album/playlist names with spaces or apostrophes as one argument.
- Download commands need album menus to render; the headless player has no
  window, so no focus handling is needed.
- In the TUI, `D` downloads the highlighted search row (or a track in its
  details panel). It only works while the result list has focus, not while
  typing.
- Pushing downloads into the Chrome profile needs Chrome to be quit: `ytm sync
  --to-chrome` refuses while it is running. The TUI pushes the exact item you
  pressed `D` on automatically when Chrome is closed; otherwise it shows an
  `↑ N TO CHROME` badge.
- `ytm sync` never replaces a player store that holds downloads Chrome lacks;
  it pushes them first when Chrome is closed or reports them as pending.
- `ytm seek` sets the player's `currentTime`; it accepts seconds (`90`), `m:ss`,
  `h:mm:ss`, relative (`+15`, `-15`) and percentages (`50%`).
- `ytm info` merges YouTube Music, MusicBrainz and Discogs. A source that is
  unconfigured or unavailable is listed in `sources`, not raised as an error;
  Discogs needs `DISCOGS_TOKEN`. Answers persist in
  `~/Library/Application Support/ytm/song-info.json` (a year, 2000 tracks) and
  name lookups remember their resolved upload, so repeats do no network work.
  `--cached` forces that path. In the TUI, `i` opens the song info card (for the
  playing track, or the queue row the cursor is on) and `→` on a song row shows
  the same credits inline. While online the TUI walks the whole queue from the
  playing track to the end, one row at a time, skipping anything already cached
  and picking up rows appended mid-pass; offline mode never fetches.
- Exit code 1 plus `{ "error": "…" }` on stderr means failure (`error: …` with
  `--text`).

## Quick reference

```bash
ytm play "Giant Steps"            # song (also downloads it)
ytm play --album "Kind Of Blue"   # album
ytm --offline play "Pink Moon"    # only downloaded songs
ytm pause | resume | toggle | stop | next | prev | now
ytm like | unlike | shuffle on | repeat all
ytm rate [100|75%|up|down]        # playback speed
ytm seek 1:30 | +15 | -15 | 50%
ytm loop set 1:00 1:30 | mark | clear   # A–B section loop

ytm search "cool jazz" --kind albums
ytm library albums
ytm album tracks|state|download|remove|play "Chet Baker Sings"
ytm playlist list | play "Jazz" | tracks "Jazz"
ytm queue list | add "Pink Moon"
# TUI queue: x marks rows, d removes marked (or highlighted), esc clears marks

ytm download missing --dry-run
ytm download missing --limit 10
ytm download song "So What"        # one song into the player
ytm download album "Kind Of Blue"  # an album
ytm download playlist "Jazz"       # a playlist
ytm download status
ytm downloads                     # offline albums/tracks on this device
ytm sync --status                 # what each profile has, both directions
ytm sync --to-chrome              # push player-only downloads into Chrome

ytm info "So What"                # who played what, when recorded, notes
ytm info --artist "Miles Davis"   # narrow a name search
ytm info                          # the track that is playing
ytm info --cached                 # answer from the local cache, no network

ytm browser start | stop | status  # headless player lifecycle
ytm listen                         # Vidami Blue foot pedal → playback
ytm listen --calibrate             # guided capture of every pedal switch
ytm tui                            # full-screen player; `/` searches
ytm doctor
```

## Intent mapping

- "play X" → `ytm play "X"`; if the user means an album, add `--album`.
- "play my <album>" → `ytm album play "<album>"` (library, not catalog).
- "what's playing?" → `ytm now`.
- "queue X" / "play X next" → `ytm queue add "X"` (appends; there is no
  play-next command, and albums are not queued as a unit).
- "what's in the queue?" → `ytm queue list`.
- "remove from the queue" → in the TUI: `x` marks one or more queue rows, `d`
  removes all marked rows (or just the highlighted row when none are marked),
  `esc` clears the marks. Rows are removed from YouTube Music's own queue.
- "who played on this?" / "who plays <instrument> on X?" / "when was X
  recorded?" → `ytm info "<song>"`; add `--artist` to disambiguate, and omit the
  query for the current track. Discogs is the instrument-level source and needs
  `DISCOGS_TOKEN`; MusicBrainz supplies session dates and studios; YouTube Music
  supplies the album blurb, artist bio and the label's composer/producer
  delivery credits. Check the `sources` list before claiming a source is silent.
- "search while the TUI is open" → press `/` there: live results over the
  catalog, library and downloads, in a box over the dimmed player. Filters in
  the query: `s:`/`a:`/`p:` (songs, albums, playlists) as a word of their own,
  and `@artist` to the end, e.g. `a: @miles davis`; `enter` queues the selection after the
  current item and starts it (albums/playlists in full) without replacing the
  queue. `↓` focuses the result list, where `q` appends the highlighted row to
  the end of the queue without changing playback. `→` opens an inline details
  panel with every track of an album/playlist, or the credits and recording
  facts of a song; `↓` enters that track list and
  `↑`/`↓` walk it, with `enter`/`q` playing or queueing the highlighted track.
  `←` closes the panel, `↑` past the top returns to typing, and `esc` closes.
  With the result list focused, `D` downloads the highlighted row (or the track
  selected in the details panel): songs first, albums/playlists in full. A
  downloaded row shows `💾`; if Chrome is closed the item is also pushed into
  Chrome's official downloads. Offline mode limits it to downloaded rows.
- "my Chrome downloads are missing from the CLI/TUI" → YouTube Music keeps
  downloads per browser profile. Run `ytm sync` (or use the TUI, which runs
  `ytm sync --auto` in the background at startup and shows CHECKING/SYNCING) to
  copy Chrome's store into the headless player; it only imports when the player
  has nothing Chrome lacks, otherwise it reports pending. Re-run it after
  downloading more in Chrome.
- "get downloads from the TUI into the official Chrome app" → quit Chrome, then
  run `ytm sync --to-chrome` (or `ytm sync`, which pushes first when Chrome is
  closed). The TUI already does this per item after `D` when Chrome is quit;
  with Chrome open it shows `↑ N TO CHROME` until the next push. `ytm sync
  --status` shows both directions.
- "download everything missing" → dry-run first, report the count, then run it
  and report the stats.
- "is <album> downloaded?" → `ytm album state "<album>"`.
- "play offline" / "only downloaded songs" → add `--offline` (or set
  `YTM_OFFLINE=1`); it covers play, album/playlist play, queue add and filters
  search/library reads. Do not add `--offline` unless asked: online `play`
  downloads the track it plays.
- "stop listening" → `ytm stop` (pause and rewind); `ytm pause` keeps the
  position; to shut the hidden browser down entirely use
  `ytm browser stop`.
- "my foot pedal does nothing" (Vidami Blue) → `ytm listen --learn` to see the
  chord a pedal sends, then `ytm listen` (or `--map`) to act on it. The pedal is
  a HID keyboard, not a media remote; `native/hid-listen.swift` reads it.
  `ytm listen --calibrate` draws the pedal and walks through every switch.
- "loop this part" / "practice 1:00 to 1:30" → `ytm loop set 1:00 1:30`;
  `ytm loop clear` ends it. The Loop switch does the same in three taps.
- "signed out", "not signed in", or ads on a Premium account → `ytm browser login`
  and sign in in the window it opens. Never re-copy Chrome's cookies over a
  profile that has its own session; that is what logs it out.

## Layout

```
src/        CLI implementation (cdp.ts = headless player, platform.ts = Chrome
            discovery and XDG/macOS paths, hid.ts = foot pedal listener + hidutil
            remap, pedal-guide.ts = calibration, loop.ts = A–B section loop,
            tui/ = full-screen player)
native/     hid-listen.swift, the HID reader built by `npm run build:native`
scripts/    packaging (macOS .pkg, Linux tarball, embedded Node runtime) and
            scripts/verify-linux.sh (Linux cookie + Chrome smoke test)
skills/     portable AI skill(s)
README.md   user documentation
```
