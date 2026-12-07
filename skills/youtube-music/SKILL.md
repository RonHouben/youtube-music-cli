---
name: YouTube Music
description: Control the signed-in YouTube Music client from the shell with the `ytm` CLI — play/pause, search, library albums, playlists, and offline downloads. Use when the user asks to play music, control playback, inspect their YouTube Music library, or download/remove albums.
---

# YouTube Music (`ytm`)

`ytm` is a TypeScript CLI at `~/code/private/youtube-music-cli` (linked on PATH).
It drives the YouTube Music web client that is signed in to Chrome. By default it
runs a private, windowless Chrome of its own (`--headless`); `--tab` drives the
YouTube Music tab in your open Chrome instead, and `YTM_BACKEND` picks a default.
Always prefer `--json` when you need to parse the result; human output otherwise.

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
ytm next
ytm prev
ytm now
ytm like
ytm unlike
ytm mute
ytm unmute
ytm seek 1:30             # also: 90, +15, -15, 50%
ytm shuffle on|off
ytm repeat off|all|one
ytm tui                   # full-screen player + live audio visualizer (needs a TTY)
```

Inspect:
```bash
ytm now --json
ytm search "cool jazz" --kind songs --json
ytm search "cool jazz" --kind albums --json
ytm library albums --json
ytm album tracks "Chet Baker Sings" --json
ytm album state "Chet Baker Sings" --json
ytm playlist list --json
ytm playlist tracks "Jazz" --json
```

Play library content:
```bash
ytm album play "Chet Baker Sings"
ytm playlist play "Jazz"
```

Foot pedal (Vidami Blue, or any HID keyboard via `--device`):
```bash
ytm listen                    # left=prev, middle=toggle, right=next
ytm listen --learn            # press a pedal to print the chord it sends
ytm listen --map "ctrl+[=prev,ctrl+k=toggle,ctrl+]=next"
```
The pedals send key chords, not media keys. `ytm listen` reads the raw HID
reports and also remaps that device's keys to F13-F19 while it runs so the
chords do not reach the frontmost app. Needs Input Monitoring for the terminal.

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
```

## Notes

- `--json` can go before or after the command.
- Album and playlist names with spaces/apostrophes must be one quoted argument.
- With `--tab`, download commands bring the YouTube Music tab to the front; the
  album action menus only render in a visible tab, so `download missing` holds
  focus while it runs. The headless backend needs no focus.
- `ytm seek` sets the player's `currentTime`: seconds (`90`), `m:ss`, `h:mm:ss`,
  relative (`+15`/`-15`) or percentages (`50%`). It works while paused too.
- Playback controls act on the player bar of the signed-in player; they do not
  open the YouTube Music app/PWA.
- `ytm browser stop` shuts the headless player down; `ytm pause` only stops the
  music. The headless player keeps running between commands on purpose.
- `queue add` appends a song to the player's queue and `queue list` reads it;
  there is no album-level queue command and no play-next.
- `album state` returns `downloaded` / `not_downloaded`; downloads are
  device/profile-specific and do not sync to other devices.
- Exit code 1 and a line starting with `error:` means the command failed; include
  that text when reporting back.

## Workflow hints

- "Play X" → `ytm play "X"`. If the user means an album, use `--album`.
- "Open a player in the terminal" / "show a visualizer" → `ytm tui` (interactive;
  only in a real terminal). Keys: space, n/p, ←/→, m, l, s, r, j/k, enter, q.
- "Play my <album>" → prefer `ytm album play` (library, not catalog search).
- "What's playing?" → `ytm now --json`.
- "Download all missing albums" → `ytm download missing --dry-run` first, report
  the count, then run `ytm download missing` and report the final stats.
- For a specific album's download state, use `ytm album state`.

Full docs: `~/code/private/youtube-music-cli/README.md`.
