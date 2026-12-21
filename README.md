# youtube-music-cli

A TypeScript CLI to control the YouTube Music client that is signed in to your
Chrome profile: play, pause, library, playlists, search, and the offline
downloads library.

No extension, no MCP server, no screenshots. The CLI drives the real YouTube
Music web client and uses the library API through `youtubei.js`.

## How it works

`ytm` drives a private, windowless Chrome over the Chrome DevTools Protocol. It
needs no open tab and no visible window. It keeps its own persistent profile at
`~/Library/Application Support/ytm/headless` on macOS and
`$XDG_STATE_HOME/ytm/headless` (usually `~/.local/state/ytm/headless`) on Linux,
so you stay signed in, and on first use it imports your YouTube cookies from
Chrome (decrypted with the macOS Keychain or the Linux login keyring). It runs as
a separate Chrome process: on macOS there is no Dock icon and nothing in
`/Applications`. `--headless` is still accepted for compatibility.

Search and library reads go through the YouTube API using those same cookies, so
they never need a browser at all.

Playback is an ordinary Chrome media session. On macOS the **Now Playing** panel
and the media keys (F8/F9, next/previous) control it; on Linux Chrome exposes the
same session through MPRIS when the desktop supports it.

## Requirements

- macOS or Linux with Google Chrome or Chromium installed and signed in to
  <https://music.youtube.com> at least once
- Linux: `secret-tool` (libsecret) or KWallet for cookie decryption. Without a
  keyring Chrome uses its hardcoded `peanuts` password, which also works; set
  `YTM_COOKIE_PASSWORD` if your setup uses a different password.
- YouTube Music Premium (for downloads)
- Node.js 22+ only for a source install; the installers bundle their own runtime
  (the CLI uses the built-in `WebSocket` and `node:sqlite`)
- Foot-pedal support (`ytm listen`) is currently macOS-only

## Install

Prebuilt artifacts are attached to every
[release](https://github.com/RonHouben/youtube-music-cli/releases):

| Asset | What it is |
| --- | --- |
| `ytm-<version>.pkg` | macOS installer. Puts `ytm` in `/usr/local/bin`, with a bundled Node runtime and single-file CLI in `/usr/local/libexec/ytm`. No npm, no Node needed. |
| `ytm-<version>-linux-x64.tar.gz` | Linux archive with `bin/ytm` and a bundled Node runtime in `libexec/ytm`. Extract it, put it somewhere permanent, and link `bin/ytm` onto your `PATH`. No npm, no Node needed. |

GitHub still adds its generated "Source code" archives to every release; those
are not installable.

### From a macOS release

```bash
sudo installer -pkg ytm-<version>.pkg -target /
# ...or just double-click the .pkg
```

The build is ad-hoc signed, not notarised (that needs a paid Apple Developer
account). macOS therefore refuses a freshly downloaded installer with "Apple
could not verify …", and recent versions no longer offer an Open button for
`.pkg` files. Clear the quarantine flag, then open it:

```bash
xattr -d com.apple.quarantine ytm-<version>.pkg
open ytm-<version>.pkg
```

Uninstall:

```bash
sudo rm -rf /usr/local/bin/ytm /usr/local/libexec/ytm
```

### From a Linux release

```bash
tar -xzf ytm-<version>-linux-x64.tar.gz
sudo mv ytm /opt/ytm
sudo ln -sf /opt/ytm/bin/ytm /usr/local/bin/ytm
ytm doctor
```

Uninstall:

```bash
sudo rm -rf /opt/ytm /usr/local/bin/ytm
```

### From source

```bash
git clone https://github.com/RonHouben/youtube-music-cli
cd youtube-music-cli
npm install
npm run build
npm link          # puts `ytm` on your PATH
```

## Commands

```bash
ytm play "Giant Steps"          # search and play a song
ytm play --album "Kind Of Blue" # play an album
ytm pause | resume | toggle
ytm stop                       # stop playback and rewind to the start
ytm next | prev
ytm now
ytm tui                        # full-screen player with braille art + audio visualizer
ytm like | unlike
ytm shuffle [on|off]
ytm repeat off|all|one
ytm seek 1:30 | +15 | -15 | 50%

ytm search "cool jazz" --kind songs
ytm search "cool jazz" --kind albums
ytm library albums
ytm album play "Chet Baker Sings"
ytm album tracks "Chet Baker Sings"
ytm album state "Chet Baker Sings"
ytm album download "Chet Baker Sings"
ytm album remove "Chet Baker Sings"

ytm playlist list
ytm playlist play "Early Morning"
ytm playlist tracks "Early Morning"

ytm queue list                 # the player's own queue
ytm queue add "Pink Moon"      # add a song to the end of it

ytm download missing [--dry-run] [--limit N]
ytm download song "So What"        # one song into the player profile
ytm download album "Kind Of Blue"  # an album from search
ytm download playlist "Jazz"       # a playlist from search
ytm download status
ytm downloads                  # what is downloaded offline on this device
ytm downloads --ids            # stored IDs only, no UI
ytm sync                       # reconcile the player and Chrome (safe both ways)
ytm sync --status              # show what each profile has, both directions
ytm sync --to-chrome           # push player-only downloads into Chrome (quit Chrome first)

ytm browser start | stop | status   # headless player lifecycle
ytm browser login              # sign the private profile in once
ytm doctor

ytm info "So What"             # who played what, when it was recorded, notes
ytm info --artist "Miles Davis"
ytm info                       # credits for whatever is playing now
ytm info --video <id> --refresh

ytm listen                    # foot pedal (Vidami Blue) → playback
ytm listen --learn            # print the chord each pedal sends
ytm listen --calibrate        # guided capture of every switch
ytm loop set 1:00 1:30        # A–B section loop (Loop switch)
```

Every command prints structured JSON (one object or array) by default. Ask for
human-readable output with the global `--text` flag, before or after the
command:

```bash
ytm now                # JSON: title, byline, elapsed, duration, playing, volume…
ytm now --text         # ▶ or ⏸ line with the track, album and progress
ytm library albums --text
```

Errors follow the same rule: exit code 1 plus `{ "error": "…" }` on stderr
(`error: …` with `--text`).

## Song information

`ytm info` answers "who played on this, and when was it recorded". It is the
same engine behind the TUI's song detail panel and the `i` card, and it merges
three sources, each of which is optional in practice:

| Source | Contributes | Needs |
| --- | --- | --- |
| **YouTube Music** | album blurb, artist biography, the label's delivery metadata (℗ line, release date, composer/producer) | nothing |
| **MusicBrainz** | performer relationships with instruments, session dates, studios, the original release | nothing (1 request/second, cached) |
| **Discogs** | deep personnel, pressing label and catalogue number, liner notes | `DISCOGS_TOKEN` |

```bash
ytm info "So What"
ytm info "So What" --artist "Miles Davis"   # narrow the search
ytm info                       # the track that is playing
ytm info --video dQw4w9WgXcQ   # a specific upload
ytm info --cached              # answer from the cache only, no network
ytm info --refresh             # ignore the cache
ytm info --no-discogs          # skip a source
```

`--text` prints a personnel table with the album, recording date and a notes
section; JSON keeps the same data plus a `sources` list saying what answered and
what did not. A source that is unavailable, slow or unconfigured is reported
there instead of failing the command, so the answer always comes back.

Discogs is the strongest source for instrument-level credits and is the only one
that needs configuring: create a personal access token at
<https://www.discogs.com/settings/developers> and export it.

```bash
export DISCOGS_TOKEN=your-token   # add to ~/.zshrc to keep it
```

Answers are cached, so the database grows as you listen. Under
`~/Library/Application Support/ytm` on macOS (`$XDG_CACHE_HOME/ytm` on Linux)
the app keeps `song-info.json` (up to 2000
tracks, a year) and `search-details.json` (up to 500 album/playlist expansions,
a month); a name you have looked up once also remembers which upload it
resolved to, so repeat lookups skip the catalogue search. The TUI reads the same
files, so a track inspected in `ytm info` opens instantly in the `i` card and
vice versa. `ytm info --cached` answers without touching the network once a
track is in there — the closest thing to an offline line-notes database.

When a source returned an error rather than simply having no data, the cached
answer expires after an hour so the next run retries it. Offline mode in the TUI
(`o`) reads the cache only and never fills it; look a track up once online and
it stays available.

## TUI

`ytm tui` takes over the terminal with a full-screen player: the current track
and progress across the top, the player queue down the right, and a stage in the
middle — the current cover art rendered as static coloured braille dots, with a
live audio visualizer composited over the artwork. There is no separate
background panel, and the overlays merge with the cover's braille dots, so the
art shows through the effects instead of being replaced by black cells. Press
`v` to cycle nine styles — spectrum bars, mirrored bars, audio dots,
oscilloscope ribbon, radial spectrum, flow field, orbiting particles, frequency
rain and Lissajous scope — and `shift+v` to go back. The oscilloscope and
Lissajous modes read the time-domain signal, with the Lissajous figure using the
left and right channels separately.
The visualizer cycles through the cover's most prominent colours — a coloured
accent wins over a white or black background — with a lightness that keeps the
glyphs legible against the artwork. Loud passages and beats speed up the colour
cycle and drive the effects; intense sections mix colours almost continuously.
Moving the mouse through it scatters the visualizer's glyph cells and they
spring back; the artwork underneath stays still. Braille gives the highest
spatial resolution the terminal cell grid can offer: 2×4 dots per cell, about
25,000 dot samples in a typical stage. Colour follows `COLORTERM`/`TERM`
(truecolor, 256 or 16 colours; `NO_COLOR` disables it).

The queue pane shows each track's title with its artist underneath and the
length on the right (a single line per track when the pane is short), starting
with the track that is playing and everything still upcoming; tracks that have
already played drop off, so it stays a queue instead of growing into a history.
Move the selection with `j`/`k` and play it with `enter`, or hover the queue
pane and use the mouse wheel or trackpad to scroll it; scrolling back to the
current row resumes following playback. Press `backspace` on a highlighted
queue row to remove it.

```bash
ytm tui                # 30 fps
ytm tui --fps 12       # lighter on the CPU
ytm tui --no-queue     # single-pane layout
ytm tui --sync         # force a background Chrome download sync
ytm tui --no-sync      # skip the startup download check
ytm tui --vis auto     # follow the song's sections (default)
ytm tui --vis dots     # keep one visualizer style
```

On startup the TUI checks the download stores in the background (`ytm sync
--auto`) and imports Chrome's new downloads when the player has nothing Chrome
lacks; if both sides moved it reports the pending items instead. It never pushes
the whole library at startup: an item you download with `D` is pushed
individually when Chrome is quit. The UI never waits: a `CHECKING` / `SYNCING`
badge, a stage banner and the footer show what is happening, the player is left
alone while checking, and the TUI reconnects after an import finishes.
`↑ N TO CHROME` means N downloads are waiting for Chrome to quit; run `ytm sync
--to-chrome` once it is closed. `--sync` forces an import; `--no-sync` turns the
check off.

| Key | Action |
| --- | --- |
| `space` | play / pause |
| `n` / `p` | next / previous track |
| `←` / `→` | seek −5s / +5s |
| `l` | like / unlike |
| `s` / `r` | shuffle / cycle repeat |
| `j` / `k` | move in the queue |
| `backspace` | remove the selected queue item |
| `enter` | play the selected queue item |
| `/` | search the catalog, your library and downloads |
| `D` | download the highlighted search result (with the result list focused) |
| `o` | toggle offline mode (only downloaded tracks) |
| `v` / `shift+v` | next / previous visualizer style (turns auto off) |
| `a` | toggle automatic visualizer switching |
| `i` | song info card: personnel, recording date and notes |
| `q` | quit |

Press `i` for the song info card: a scrollable panel over the player with the
album, recording date and studio, the full personnel list with instruments, and
notes — album blurb, artist biography and derived facts. `j`/`k` scroll, `i` or
`esc` closes. It answers from a cache first, so a track you have already looked
at opens instantly; the first lookup of a new track may take a moment while the
sources answer. While online, the TUI walks the **whole queue** in the
background — from the track that is playing to the end — so the card is ready
for whatever you select. Anything already cached is skipped, tracks YouTube
Music appends while the pass runs are picked up on the next one, and moving the
cursor brings that row to the front of the queue. Offline mode never fetches —
it only reads what is already cached.

Press `/` for a live search: results appear as you type, in one relevance-ranked
list in a box over the dimmed player. It covers YouTube Music
songs, albums and playlists, the albums and playlists in your library, and the
tracks/releases you have downloaded. Downloaded rows show a `💾` in front of
the title and library rows a `LIB` tag; duplicates are merged. Query words are
matched independently and in any order, so `miles blue` finds *Kind Of Blue* by
Miles Davis, combined with a year even (`miles 1959`), and small typos such as
`miels davsi` are tolerated. Filters narrow the results: `s:`, `a:` and `p:`
(or `song:`, `album:`, `playlist:`) as a word of their own keep only songs,
albums or playlists, and `@` keeps only results by an artist, up to the end of
the query. They combine and light up as you type them: `a: @miles davis` lists
albums by Miles Davis, `s: so what @miles` his recordings of *So What*, and
`p: late night jazz` only playlists; the box's title shows the active filters.
Typing edits the query; `↓` moves focus to the
result list, and `↑` past the top result returns to the text box. With a row
highlighted, `enter` queues it next and starts it (a song starts that track; an
album or playlist starts in full) without replacing the queue — everything that
was already queued still plays after the selection. Press `q` while the result
list is focused to instead append the row to the end of the queue without
changing what is playing. With a row focused, `→` opens an inline details panel:
songs add personnel, recording date and a few facts under the artist, album and
duration, while albums and playlists list every track with their count and total
runtime. `↓` enters the track list and
`↑`/`↓` walk it; `enter` plays the highlighted track and `q` queues it, just
like a search result. `←` closes the panel, and details are cached for the
session. `esc` closes, and `ctrl+u` clears the query. In the text box, `←`/`→`
move the cursor between letters to fix a typo (`⌥←`/`⌥→` jump a word, `home`/`end`
or `ctrl+a`/`ctrl+e` to either end), and `backspace`, `delete` and `ctrl+w` edit
at the cursor. With the result list
focused, `D` downloads the highlighted row: a song, an album or a playlist in
full, or the track selected in a details panel. The exact track gets its `💾`
badge and is immediately usable in offline mode. If Chrome is quit, the same
item is also pushed into Chrome's official downloads in the background; if
Chrome is open, the header shows `↑ N TO CHROME` and `ytm sync --to-chrome`
catches up once it is closed. Playing a result still does not download it — only
`D` does. If the app's search only offers a different release of the same song,
that release is downloaded, the status says `saved a matching version`, and the
returned search shows the downloaded release under its own `💾` row.
With offline mode on (`o`), search matches only what is stored on the device,
so `D` has nothing new to fetch there.

The visualizer reads the page's `<video>` element through a WebAudio analyser
injected into Chrome, so the foreground motion follows the actual mix rather
than an animation. The player page samples the current cover art at up to 2000px
(the image host usually caps it around 1440px) into a detail-preserving 480×240
grid, which is drawn as static braille artwork. The lower part of the stage is
the audio visualizer, drawn over the art with a transparent background. `v`
cycles the full set of styles. Its palette cycles through
the cover's most prominent colours (a coloured accent wins over a white or black
background), with a lightness that keeps the glyphs legible against the art.
Audio energy drives the cycle: louder passages advance it faster and widen the
cross-fade so colours mix continuously. By default the style follows the song:
the stage tracks short, medium and long energy windows, plus beat density and
brightness, to tell an intro from a chorus from a breakdown, and morphs to a
suited style when the passage changes. The cover only provides a cold-start
guess until there is enough audio. Switches are confirmed over a few seconds,
respect a dwell time and are capped per track, so the stage follows the
arrangement instead of flickering. Press `v` to take over manually and `a` to
return to automatic; `--vis bars` starts on a fixed style, `--vis auto` (the
default) follows the song. The visualizer glyphs are actual voxel
particles: moving the mouse through them scatters them in every direction and
they spring back into place. The artwork behind stays still. The TUI captures
SGR mouse motion while it runs, so hold
Shift while dragging if you want to select terminal text. Click or drag along
the progress timeline in the header to scrub through the current track. When the audio element
isn't reachable (casting to
another device, or the tap is blocked) the visualizer settles into a quiet idle.
If the player is signed out or the connection stalls, the TUI stays up, keeps
the last track on screen and shows a banner — it reconnects on its own. When the
cover cannot be read (offline, CORS or no artwork) the stage falls
back to a generated blue-hour scene.

Tracks crossfade into each other by default: the ending track fades out while
the next one (including an album selected from search) fades in over 3 seconds,
using a muted preloaded player so the incoming track starts from its beginning.
Set `YTM_CROSSFADE=5` to change the overlap in seconds, or `YTM_CROSSFADE=0` to
disable it.

It needs a real terminal (`isatty`), like any other command.

## Offline downloads

Downloads are stored on the device, not on YouTube's servers, so there is no API
call that lists them. `ytm downloads` reads the local IndexedDB store instead.
With the default `--source auto` it uses the player when that works (and can ask
the app's local downloads views for titles), otherwise it opens a throwaway
headless Chrome on a copy of your Chrome profile's IndexedDB metadata — no
Apple Events, no sign-in, no copy of the 13 GB of media.

```bash
ytm downloads                # structured JSON: source, counts, albums, tracks
ytm downloads --albums       # albums only
ytm downloads --tracks       # tracks only
ytm downloads --ids          # stored IDs only
ytm downloads --source player          # force the player profile
ytm downloads --source chrome-profile  # force the Chrome profile
ytm downloads --profile "$HOME/Library/Application Support/Google/Chrome/Profile 1"
```

Only the LevelDB keys are read, so it works while Chrome is running. Titles and
artists are resolved from the YouTube Music API — library album details cover
most downloads, and leftover ids are looked up individually — then cached in
`~/Library/Application Support/ytm/offline-names.json` on macOS
(`$XDG_CACHE_HOME/ytm/offline-names.json` on Linux). The first run after a
large import takes a few seconds; later runs reuse the cache. If the API is
unreachable, the result lists the stored IDs.

### Download inventory and recovery

`ytm` keeps a durable last-known verified download inventory in
`~/Library/Application Support/ytm/download-inventory.json` on macOS
(`$XDG_STATE_HOME/ytm/download-inventory.json` on Linux), outside both
browser profiles. Each entry records the source (`player` or `chrome-profile`),
the profile path, the download IDs and when they were last verified. It is only
updated from a non-empty authoritative read, never from an empty or failed one.

If a profile that previously held downloads drops to zero or loses previously
verified IDs, or a read becomes unavailable, `ytm sync`, `ytm sync --status`,
`ytm doctor`, `ytm downloads` and the TUI banner show a warning even when the
two empty profiles agree (`upToDate=true`). Normal `ytm sync` blocks
destructive changes in that state until you inspect; `--force` confirms a
replacement and resets the verified baseline. A one-sided empty player with an
intact Chrome store is recovered by the normal sync, and `ytm sync --to-chrome`
pushes an intact player into a lost Chrome store without `--force`. A first-use
empty library is reported as such, with no prior inventory to compare against.

`ytm sync` is rollback safe. It stages both stores completely before touching
the originals, records which paths it actually changed, restores them on any
partial swap, restart or validation failure, and keeps `*.pre-sync-*` backups
until a fresh authoritative read after restart proves the expected download IDs
are present. Only then are the backups removed. Matching counts, cached titles
or two empty results are not accepted as proof.

If recovery itself fails, the backups are kept and the error names their paths.
Recovery is always manual and non-destructive:

1. Check the account and profile first: `ytm doctor`, `ytm sync --status`,
   `ytm downloads --ids --source player`, and `ytm downloads --source
   chrome-profile --profile <dir>`.
2. Do not run `ytm sync --force`, clear profile data or start a bulk
   re-download — two empty profiles agreeing on zero does not prove the reset
   was intentional.
3. Quit ytm and Chrome, then copy the player profile
   (`$XDG_STATE_HOME/ytm/headless`, `~/Library/Application Support/ytm/headless`
   on macOS), the Chrome IndexedDB folder and `download-inventory.json` aside.
4. Inspect the inventory IDs and any `*.pre-sync-*` folders beside the
   IndexedDB stores; compare them with the current stores before restoring.
5. If one profile still holds the expected IDs, confirm it and run the normal
   `ytm sync` without `--force` (or the normal sync for a lost player, or
   `ytm sync --to-chrome` for a lost Chrome store). To restore a backup, copy
   the current folder aside first and restore only what is missing.

Limits: metadata alone cannot restore offline media. Download IDs, cached
titles and the inventory are not media; only a profile/media backup or
downloading again restores the files. With no prior verified inventory, an
empty library cannot be distinguished from first use. On the reported macOS
incident, the timing observations (media directory modified shortly after a
page load, Chrome's databases recreated later, reauthentication, zero downloads
in both profiles) cannot by themselves prove deletion cause: session loss,
startup sync and the sync rollback defect are not distinguishable from those
observations alone. The fixtures reproduce the mechanisms, not the historical
cause; only inspecting a preserved backup or the profile's own logs can settle
that. No automatic recovery is run.

Downloads belong to one profile, and Google does not sync them between
profiles. `ytm sync` keeps the two stores in step without silently dropping a
download:

```bash
ytm sync                 # import Chrome's new downloads; push player-only ones first when Chrome is quit
ytm sync --auto          # background check at TUI startup: import only, never push
ytm sync --status        # player vs Chrome, both directions
ytm sync --to-chrome     # push player-only downloads into Chrome (quit Chrome first)
ytm sync --pull-only     # only import; leave player-only downloads pending
ytm sync --force         # allow an import that drops player-only downloads
ytm tui --sync           # force a background import when the TUI starts
```

An import stops the headless player, replaces its IndexedDB and media store with
a snapshot of Chrome's, and starts it again. On APFS the multi-GB media store is
cloned, so it is fast and shares disk blocks. The snapshot is not live, so run
`ytm sync` again after downloading in Chrome.

A pull is only allowed when the player holds nothing Chrome lacks. If both sides
have new downloads, `ytm sync` pushes the player-only ones to Chrome first (when
Chrome is quit) and then imports; if Chrome is open, it reports them as pending
instead. Pushing replays the app's own Download action in your real Chrome
profile, so the files land in the official Chrome downloads exactly as if you
had clicked Download there. It needs Chrome to be quit: ytm refuses to write the
profile while Chrome is running and cleans up stale singleton files. `--auto`
never pushes a whole backlog at startup; pressing `D` pushes one item, and `ytm
sync --to-chrome` does the rest. Use `--source chrome-profile` to inspect Chrome's
store without importing it.

## Offline mode

`--offline` (or `YTM_OFFLINE=1`) narrows everything to what is already stored on
this device:

```bash
ytm --offline play "Pink Moon"
ytm --offline search "nick drake"
ytm --offline library albums
ytm --offline album tracks "Pink Moon"
ytm --offline playlist list
ytm --offline queue add "Pink Moon"
YTM_OFFLINE=1 ytm now
```

A track plays only when its video id is in the local media store; an album or
playlist counts when its playlist id is stored. Anything that would play
something else exits 1 with a JSON error, and reads (`search`, `library albums`,
`album tracks`, `playlist list`, `playlist tracks`) filter their results down to
downloaded entries.

The index is read from the player being driven, never from another profile: the
headless player and your Chrome profile keep separate stores, so offline mode
fails with a hint when the active player has nothing downloaded but another
profile does. Run `ytm sync` first to copy Chrome's downloads into the headless
player.

Without `--offline`, `ytm play` keeps a copy of the track it is about to play
(`album play` does the same for the album) and reports what the menu said in
`"download"`: `downloaded`, `already_downloaded`, `menu_failed` or an error
string. Playback still starts when that best-effort download does not.

The TUI starts in the same mode (`ytm tui --offline`) and `o` toggles it live.
A filled `ONLINE` / `OFFLINE` pill to the right of the clock always shows the
current mode; offline also adds a banner under the progress bar. Queue rows that are not
downloaded dim, `n`/`p` jump to the next/previous downloaded track instead of
the next queue slot, and `enter` refuses a row that is not stored. To read the
store the TUI asks the player once, so the toggle takes a moment and reports the
count it found.

## Foot pedal (Vidami Blue)

The Vidami Blue has five switches — Speed, Loop, Back, Play/Pause and Forward —
and each one sends a different key chord on tap and on hold (all `Ctrl` chords,
not media keys). YouTube Music ignores them, which is why the pedal looks
unsupported.

`ytm listen` reads the pedal's raw HID reports and maps the chords to player
actions, so it works with the headless player, with another app in front, and
with no window open:

| Switch | Tap | Hold |
| --- | --- | --- |
| Speed | slower: 100 → 75 → 50 → 35 → 20% | back to 100% |
| Loop | 1st: loop start, 2nd: loop end, 3rd: clear | repeat the track on/off |
| Back | back 5 seconds | back to the start (of the loop, if set) |
| Play/Pause | play / pause | normal speed, loop off, then play |
| Forward | forward 5 seconds | forward 15 seconds |

```bash
ytm listen                                   # the mapping above
ytm listen --learn                           # print the chord each switch sends
ytm listen --map "ctrl+p=next,ctrl+,=next"   # override individual chords
ytm listen --preset shift                    # firmware that sends Shift chords
ytm rate 125%                                # playback speed (what Speed uses)
```

Actions: `toggle`, `play`, `pause`, `next`, `prev`, `like`, `unlike`,
`seek_back`, `seek_forward`, `seek_back_far`, `seek_forward_far`, `restart`,
`speed_down`, `speed_up`, `speed_reset`, `play_normal`, `repeat_one`,
`repeat_off`, `repeat_toggle`, `loop`, `loop_clear`.

The section loop also works without the pedal, and lives in the player, so it
keeps going after the CLI exits and clears itself when the track changes:

```bash
ytm loop                 # status
ytm loop mark            # same as a Loop tap: start, then end, then clear
ytm loop set 1:00 1:30   # loop an exact section (also +0 +10, 50% 60%)
ytm loop clear
```

`ytm listen --calibrate` walks through every switch on a drawing of the pedal
(tap, hold and the mode combos) and saves the raw HID reports to
`~/Library/Application Support/ytm/pedal-calibration.json`.

The defaults assume **Video Control mode**, the pedal's default: hold Speed and
Forward, then tap Back to return to it (hold Speed and Forward, tap Play/Pause
prints the current mode as text). The DAW and page-turning modes send different
chords: run `ytm listen --learn`, press each switch, and pass what you see to
`--map`. A mode switch itself shows up as a multi-key chord such as
``ctrl+`+ctrl+,``.

While it runs, `ytm listen` uses `hidutil` to map that device's keys and its
modifiers to "no key", so chords like `Ctrl+K` never reach the frontmost app (in
Chrome that would open the address bar; in a terminal `Ctrl+]` would scroll the
history). Spare keys are not silent enough: F14/F15 change the screen
brightness, and a terminal turns `Ctrl+F20` into cursor keys. Only your pedal is
affected, never the built-in keyboard. It reads the original chord from the device and
restores the mapping on exit. Match a different device with `--device <name>`;
`--no-remap` leaves the chords visible to other apps.

macOS requires **Input Monitoring** for the terminal (System Settings → Privacy &
Security → Input Monitoring). The helper is built by `npm run build:native`
(Xcode command line tools) and is included in the `.pkg`. `ytm doctor` reports the
helper path and connected pedal.

## Notes

- There is nothing to open. `ytm browser start` warms the player up in the
  background; `ytm browser stop` quits it. The player keeps running between
  commands, so music continues after the CLI exits.
- `ytm browser status` reports the port (9333), profile, page and sign-in state.
  `YTM_HEADLESS_PORT` and `YTM_HEADLESS_PROFILE` override the port and profile.
- `YTM_CHROME` picks the Chrome/Chromium executable and `YTM_CHROME_ARGS` passes
  extra arguments before Chrome's own flags. That covers wrappers such as
  `YTM_CHROME=/usr/bin/flatpak YTM_CHROME_ARGS="run com.google.Chrome"`, and
  containers that need `YTM_CHROME_ARGS=--no-sandbox`.
- Playback is driven through the player bar buttons. `ytm seek` sets the media
  element's `currentTime` (accepting seconds, `m:ss`, `+15`/`-15`, or `50%`), so
  it works whether the player is playing or paused. `ytm now` also reports
  `volume` (the media element's level, read-only), `muted` and the album art URL
  (`thumbnail`).
- Session cookies are read from the Chrome profile (`YTM_CHROME_PROFILE` to
  override) when the private profile is empty. Because Google rotates those
  cookies, a copied session goes stale: if the player reports it is not signed in
  (or you hear ads on a Premium account), run `ytm browser login` once and sign
  in in the window it opens. From then on the profile keeps its own session, and
  `ytm` stops overwriting it with Chrome's copy.
- Downloads remain device/profile-specific. ytm can copy them between the
  headless player and your Chrome profile, but it cannot put them on another
  device or phone.
- Pushing downloads into Chrome launches a hidden Chrome on your real profile,
  so Chrome must be quit; `ytm sync --to-chrome` refuses while it is running.
  The TUI pushes the item you just downloaded with `D` automatically when Chrome
  is closed and otherwise shows `↑ N TO CHROME`.
- Headless playback is the same ad-supported player, so a free account still
  hears ads; a Premium account only stays ad-free while the private profile is
  signed in.

## Layout

```
src/
  chrome-cookies.ts  Chrome cookie decryption (Keychain/libsecret + AES)
  cdp.ts             headless player: Chrome lifecycle + DevTools protocol
  platform.ts        Chrome discovery and XDG/macOS state directories
  backend.ts         JavaScript execution interface for the player
  api.ts             youtubei.js / ytmusic-api wrappers
  client.ts          playback + download actions (async, backend-agnostic)
  download.ts        search-row target resolution + app Download action
  sync.ts            player/Chrome download diff, safe import and push
  time.ts            seek/time parsing (unit tested)
  cli.ts             commander entrypoint
  tui/
    app.ts           full-screen player: loop, keys, header/queue/search
    scene.ts         stage: static braille art + three audio visualizers
    art.ts           braille cover-art renderer + generated fallback
    mouse.ts         SGR mouse reporting + readline-safe input filter
    canvas.ts        diffed cell grid
    braille.ts       2x4 sub-cell drawing
    term.ts          colour downgrade and text helpers
    probe.ts         page probes, the WebAudio tap and cover-art sampling
scripts/             packaging (macOS .pkg and Linux tarball, embedded Node runtime)
.github/workflows/   CI (build + tests) and release packaging
skills/youtube-music/SKILL.md   portable agent skill
AGENTS.md            cross-agent entry point
CHANGELOG.md         release notes
```

## Development

```bash
npm run build        # tsc
npm test             # node:test via tsx
scripts/package-cli.sh  # builds dist-release/ytm-<version>.pkg
scripts/package-linux.sh # builds dist-release/ytm-<version>-linux-x64.tar.gz
scripts/verify-linux.sh  # Linux cookie + headless Chrome smoke test
```

CI runs `npm ci && npm run build && npm test` on every push and pull request.

Nothing outside Node and the Chrome you already have is required: the DevTools
client is hand-rolled on the built-in `WebSocket`, with no Puppeteer/Playwright
dependency.

## AI skill (portable)

`skills/youtube-music/SKILL.md` follows the Agent Skills format (frontmatter
`name` + `description`, then a Markdown body). It is client-agnostic: point any
agent at that file, or let it discover the `skills/` directory.

`AGENTS.md` at the repo root is the short, cross-agent entry point.

Nothing in the skill is tied to a specific agent runtime.
