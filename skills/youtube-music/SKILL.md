---
name: YouTube Music
description: Control the signed-in YouTube Music client from the shell with the `ytm` CLI — play/pause, search, library albums, playlists, and offline downloads. Use when the user asks to play music, control playback, inspect their YouTube Music library, or download/remove albums.
---

# YouTube Music (`ytm`)

`ytm` is a TypeScript CLI at `~/code/private/youtube-music-cli` (linked on PATH).
It drives the YouTube Music web client that is signed in to Chrome. By default it
runs a private, windowless Chrome of its own (`--headless`); `--tab` drives the
YouTube Music tab in your open Chrome instead, and `YTM_BACKEND` picks a default.
Every command prints structured JSON by default; pass `--text` for human-readable
output.

## Before anything else

If a command fails, run `ytm doctor` first. It reports:
- the backend (`backend`) and player state (`player`),
- session cookies (`cookies`),
- API access and library album count (`albums`),
- current playback.

Nothing needs to be open with the default headless backend. `ytm browser start`
launches it, `ytm browser status` shows whether it is running and signed in, and
`ytm browser stop` quits it. With `--tab`, the YouTube Music tab
(`https://music.youtube.com`) must be open in Chrome.

## Commands

Playback:
```bash
ytm play "Giant Steps"            # search and play a song
ytm play --album "Kind Of Blue"   # play an album
ytm pause
ytm resume
ytm toggle
ytm stop                  # pause and rewind to the start
ytm next
ytm prev
ytm now
ytm like
ytm unlike
ytm seek 1:30             # also: 90, +15, -15, 50%
ytm shuffle on|off
ytm repeat off|all|one
ytm tui                   # full-screen player + visualizer (auto-syncs Chrome downloads)
ytm sync                  # import Chrome's downloads into the headless player
ytm sync --auto           # only if Chrome has new downloads
```

Inspect:
```bash
ytm now
ytm search "cool jazz" --kind songs
ytm search "cool jazz" --kind albums
ytm library albums
ytm album tracks "Chet Baker Sings"
ytm album state "Chet Baker Sings"
ytm playlist list
ytm playlist tracks "Jazz"
```

Play library content:
```bash
ytm album play "Chet Baker Sings"
ytm playlist play "Jazz"
```

Foot pedal (Vidami Blue: five switches, tap and hold; or any HID keyboard via
`--device`):
```bash
ytm listen                    # speed/loop/back/play/forward → playback
ytm listen --learn            # press a switch to print the chord it sends
ytm listen --map "ctrl+p=next,ctrl+,=next"
ytm listen --preset shift     # firmware that sends Shift chords
ytm rate 125%                 # playback speed
```
The switches send key chords, not media keys. `ytm listen` reads the raw HID
reports and also remaps that device's keys to F13-F24 while it runs so the
chords do not reach the frontmost app. Defaults assume Video Control mode;
run `ytm listen --learn` first, then `--map`. Needs Input Monitoring for the terminal.

Queue (YouTube Music's own queue):
```bash
ytm queue list
ytm queue add "Pink Moon"
```

Downloads (offline library):
```bash
ytm album download "Chet Baker Sings"
ytm album remove "Chet Baker Sings"
ytm download missing --dry-run
ytm download missing
ytm download missing --limit 10
ytm download status
ytm downloads [--ids] [--albums|--tracks]   # JSON: downloaded albums/tracks
ytm downloads --source player|chrome-profile|auto
ytm downloads --profile <chrome-profile-dir>
```

Offline mode (only what is downloaded on this device):
```bash
ytm --offline play "Pink Moon"       # error unless that track is stored
ytm --offline search "nick drake"    # results filtered to downloads
ytm --offline library albums
ytm --offline album tracks "Pink Moon"
ytm --offline playlist list
YTM_OFFLINE=1 ytm now                # env var instead of the flag
```
Online `play` (no `--offline`) also downloads the track it is about to play; the
JSON says what the menu did (`downloaded`, `already_downloaded`, `menu_failed`).
Offline mode reads the store of the player being driven, so a headless player
and Chrome (`--tab`) have separate downloads; if the active one is empty the
command fails and names the profile that does have them.

## Notes

- `--text` can go before or after the command.
- Album and playlist names with spaces/apostrophes must be one quoted argument.
- With `--tab`, download commands bring the YouTube Music tab to the front; the
  album action menus only render in a visible tab, so `download missing` holds
  focus while it runs. The headless backend needs no focus.
- `ytm seek` sets the player's `currentTime`: seconds (`90`), `m:ss`, `h:mm:ss`,
  relative (`+15`/`-15`) or percentages (`50%`). It works while paused too.
- Playback controls act on the player bar of the signed-in player; they do not
  open the YouTube Music app/PWA.
- `ytm browser stop` shuts the headless player down; `ytm stop` stops the music
  and rewinds, `ytm pause` stops it where it is. The headless player keeps
  running between commands on purpose.
- `queue add` appends a song to the player's queue and `queue list` reads it;
  there is no album-level queue command and no play-next.
- `album state` returns `downloaded` / `not_downloaded`; downloads are
  device/profile-specific and do not sync to other devices.
- Exit code 1 and `{ "error": "…" }` on stderr means the command failed; include
  that text when reporting back.

## Workflow hints

- "Play X" → `ytm play "X"`. If the user means an album, use `--album`.
- "Open a player in the terminal" / "show a visualizer" → `ytm tui` (interactive;
  only in a real terminal). Keys: space, n/p, ←/→, l, s, r, j/k, enter,
  v/shift+v (visualizer styles), `/` (search), o (offline), q. The queue pane
  hides tracks that already played and follows the current one; the mouse wheel
  over that pane scrolls its selection.
- "Search while the TUI is open" → press `/`: live results over the catalog,
  library and downloads; enter queues the selection after the current item and
  starts it (albums/playlists in full) without replacing the queue. ↓ focuses
  the result list, where `q` appends the highlighted row to the end of the queue
  without changing playback; `→` opens an inline details panel with every track
  of an album/playlist. ↓ enters the track list and ↑/↓ walk it; enter plays
  the highlighted track and q queues it; `←` closes the panel. ↑ past the top
  returns to typing; esc closes.
  Offline mode limits it to downloaded rows, and results never download.
- "Play my <album>" → prefer `ytm album play` (library, not catalog search).
- "What's playing?" → `ytm now`.
- "Download all missing albums" → `ytm download missing --dry-run` first, report
  the count, then run `ytm download missing` and report the final stats.
- "What do I have offline?" → `ytm downloads` (structured JSON). Downloads are
  per device/profile; the default
  `--source auto` reads the player profile when it can and otherwise reads your
  Chrome profile directly (no AppleScript/sign-in needed). `--ids` returns
  stored IDs; titles come from the player's downloads views.
- "My Chrome downloads are missing from the CLI/TUI" → YouTube Music keeps
  downloads per browser profile. The TUI runs `ytm sync --auto` in the background
  at startup (CHECKING/SYNCING badge); run `ytm sync` manually to import now.
  `--tab` needs JavaScript from Apple Events, which recent Chrome refuses.
- For a specific album's download state, use `ytm album state`.
- "Play offline" / "only my downloads" → add `--offline` (or `YTM_OFFLINE=1`);
  it filters search and library reads and refuses anything not downloaded. Do
  not add it unless asked: a plain `ytm play` downloads the track it plays.

Full docs: `~/code/private/youtube-music-cli/README.md`.
