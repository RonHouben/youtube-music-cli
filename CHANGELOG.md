# Changelog

## Unreleased

### Removed

- The `--tab` backend and its AppleScript bridge. The headless player is now the
  only backend, and it runs on macOS and Linux alike. `--headless` remains
  accepted for compatibility; `YTM_BACKEND` no longer selects a backend.

### Fixed

- `ytm listen` no longer leaks pedal keys into the frontmost app: the pedal's
  keys and modifiers are mapped to "no key" instead of F13–F24, which dimmed the
  screen (F14) and scrolled terminal history (Ctrl+F20).
- TUI colour runs now reset the previous ANSI background before applying a new
  style, so the stage artwork no longer tints the queue separator or queue rows.
- Search now waits for the new query's result rows instead of reusing the
  previous query's list, and a song download only matches playable rows with a
  real title match. This prevents a download from hitting a stale album,
  playlist or a different song.
- Download menus now recognise the app's "Downloaded" and "Delete from
  downloads" states and click the visible entry rather than a hidden one.

### Added

- Linux support for the headless player: Chrome/Chromium discovery from `PATH`,
  XDG state and cache directories, cookie decryption through libsecret
  (`secret-tool`) or KWallet with Chrome's `peanuts` fallback, and a
  `ytm-<version>-linux-x64.tar.gz` release archive with a bundled Node runtime.
- A Linux smoke test (`scripts/verify-linux.sh`) and CI job that decrypt a
  synthetic Chrome cookie database through both the `peanuts` fallback and a
  keyring, then launch headless Chromium through the same path the CLI uses.
- Vidami Blue pedal: the Loop switch is now a real A–B section loop (tap for
  start, end, clear) kept inside the player, and `ytm loop status|mark|set|clear`
  does the same from the shell. Holding Loop toggles repeat for the track,
  holding Back returns to the loop start, and holding Play/Pause also clears the
  loop. `ytm listen --calibrate` draws the pedal from above, lights the switch to
  tap or hold, and records the raw HID reports (`hid-listen --raw`).

- Press `D` on a focused search result (or a track in its details panel) to
  download it into the player: songs, albums, playlists and individual tracks,
  with a `💾` badge and an immediate offline index update. `ytm download
  song|album|playlist <query>` exposes the same actions from the shell. If the
  app only offers a different release of the same song, the matching release is
  downloaded and reported.
- `ytm sync` is now two-way and safe: it diffs the player and Chrome stores,
  never replaces a player store that holds downloads Chrome lacks, and can push
  those downloads into Chrome by replaying the app's own Download action on the
  real Chrome profile. New `--status`, `--to-chrome`, `--pull-only`, `--force`,
  `--only` and `--limit` options. Pushing requires Chrome to be quit and cleans
  up stale singleton files; a consent page is handled automatically.
- After `D`, the TUI pushes that exact item into Chrome in the background when
  Chrome is closed. With Chrome open it shows `↑ N TO CHROME` and the item is
  picked up by `ytm sync --to-chrome` later. `--auto` at TUI startup only
  imports and never pushes a backlog.

- The TUI stage is now static braille album art with a foreground three-mode
  audio visualizer drawn over the lower part of the artwork: spectrum bars,
  mirrored bars and audio dots. There is no background panel, so the cover
  shows through the gaps. The visualizer cycles through the cover's most
  prominent colours; a coloured accent wins over a white or black background,
  and a lightness shift keeps it legible against the art. Audio energy drives
  the cycle, so louder passages advance the palette faster and spend more of
  each segment cross-fading. `v` cycles the styles; the visualizer glyphs are
  voxel particles, so moving the mouse through them scatters them and they
  spring back, while the artwork behind stays still. The braille art follows the
  reverse-engineered layout from AI Art Weekly #116. The cover is
  requested at up to 2000px (typically host-capped around 1440px), sampled into
  a 480×240 detail-preserving grid and cached per track, with a generated
  blue-hour scene as the fallback when artwork cannot be read.

- `ytm sync`: imports the downloaded albums and tracks from your Chrome profile
  into the headless player's own store; `ytm sync --auto` skips the import when
  the player already has everything Chrome has. YouTube Music keeps downloads
  per browser profile, so this is how the CLI and TUI see the same offline
  library Chrome does without downloading everything again. The media store is
  APFS-cloned where possible; the import is a snapshot.

- The TUI checks Chrome's downloads at startup and runs `ytm sync --auto` in a
  separate background process, so opening the TUI never waits for it. A
  `CHECKING` / `SYNCING` badge, a stage banner and the footer show progress;
  polling pauses only while the player store is being replaced, and the TUI
  reconnects when the import finishes. `--sync` forces an import and `--no-sync`
  turns the check off.

- The TUI can search: `/` opens a live, debounced search over YouTube Music
  songs/albums/playlists, your library, and your downloads. Results are one
  relevance-ranked list with duplicates merged, a `💾` in front of downloaded
  rows and a `LIB` tag on library rows; `↑`/`↓` moves, `enter` plays (albums
  and playlists start in full), `esc` closes and `ctrl+u` clears. Offline mode
  narrows search to downloaded rows. Search never downloads anything: playing
  a result does not add it to your downloads.

- The TUI has an offline switch: `o` toggles it (and `ytm tui --offline` starts
  with it on). While on, an `OFFLINE` badge shows, queue rows that are not
  downloaded dim, `n`/`p` jump to the next/previous downloaded track and `enter`
  refuses rows that are not stored; the index comes from the player being
  driven, same as the CLI gate.

- `ytm stop`: stops playback and rewinds to the start of the track, for when
  pausing is not enough but shutting the player down (`ytm browser stop`) is too
  much. `ytm pause` and `ytm resume` now verify the player bar actually changed
  state and report a JSON error instead of claiming success when the click did
  not take.

- `--offline` (or `YTM_OFFLINE=1`) restricts the CLI to downloaded songs: a
  track plays only when its video id is in the local media store and an
  album/playlist only when its playlist id is stored. `play`, `album play`,
  `playlist play` and `queue add` exit 1 with a JSON error otherwise, and
  `search`, `library albums`, `album tracks`, `playlist list` and
  `playlist tracks` filter down to downloaded entries. The index is always the
  store of the player being driven, so a headless player and Chrome (`--tab`)
  cannot borrow each other's downloads; when it is empty the error names the
  profile that does have them. Without `--offline`, `play` now also downloads
  the track it is about to play (`album play` the album) and reports the menu
  action in `"download"`.

- Every command now prints structured JSON by default instead of a one-line
  summary; pass the global `--text` flag for the old human-readable output.
  `--json` still works and is a no-op. Command errors are JSON too: exit code 1
  with `{ "error": "…" }` on stderr (`error: …` under `--text`). Diagnostics and
  progress such as `download missing` still go to stderr.

- `ytm downloads`: lists downloaded albums and tracks by reading the local
  IndexedDB store (`yt-player-local-media` index keys and
  `PersistentEntityStoreDb` playlist keys) instead of probing each album's menu.
  With `--source auto` it falls back to a throwaway headless Chrome on a copy of
  your Chrome profile's metadata when the player isn't usable, so it works with
  Chrome running and without AppleScript or sign-in. Output is always structured
  JSON (`--ids` returns bare IDs and titles come from the local downloads views
  when available). Downloads are device/profile-local.

- `ytm rate [value]`: read or set playback speed (`1.25`, `125%`, `up`, `down`,
  `reset`). Applied to the media element, so it is what the pedal's Speed switch
  drives.

- `ytm listen` now covers all five Vidami Blue switches with their tap and hold
  chords instead of three pedals: Speed (cycle 100/75/50/35/20%),
  Loop (repeat one / off), Back (5 s back / start), Play/Pause (toggle / normal
  speed and play) and Forward (5 s / 15 s). `--preset shift` picks the Shift
  chord set some firmware sends, and the per-device remap now uses F13-F24.

- `ytm tui`: a full-screen terminal player. Header with track, album and
  progress; the player queue beside it; and a stage in the middle with a
  spinning record, a spectrum driven by the real audio (a WebAudio analyser
  injected into the page), drifting smoke and rising notes. Keys cover
  play/pause, next/previous, seek, like, shuffle, repeat, queue
  navigation and jump-to-track. Colours downgrade from truecolor to 256/16, and
  the layout collapses the queue on narrow terminals. It keeps the last track
  and a status banner when the player stalls or signs out, reconnecting on its
  own.

### Changed

- TUI search results no longer replace the queue: `enter` uses the app's "Play
  next", inserts the selected song/album/playlist after the current item, and
  then skips to it, so everything that was already queued continues afterwards.
  The row matcher now prefers the row's own title over an album name in a
  byline, so the right track is queued.

### Removed

- Volume and mute control: the `ytm volume`, `ytm mute` and `ytm unmute`
  commands, the TUI `+`/`-`/`m` keys and the pedal's `volume_up`/`volume_down`/
  `mute`/`unmute` actions are gone, along with their client helpers. They never
  moved YouTube's own controls, so they tended to disagree with what you heard.
  `ytm now` still reports the level and muted state read-only.

### Fixed

- Downloaded tracks and albums keep their titles: names are resolved from the
  public API (library album details plus individual track lookups) and cached,
  instead of scraping the multi-thousand-row downloads views, which could stall
  the headless renderer.
- `ytm downloads --source player` fails when the player is not usable instead of
  silently reading the Chrome profile, so a forced source means what it says.
- Downloads-view titles annotate the stored ids instead of replacing them: a
  view that did not load can no longer turn unrelated rows into "downloaded"
  items (or drop ones that are stored).

## 1.6.0 — 2026-12-04

### Added

- `ytm listen`: foot-pedal support for the Vidami Blue (and any HID keyboard
  matched by `--device`). The pedal sends key chords, not media keys, so
  YouTube Music ignored it; `ytm listen` reads the raw HID reports and maps
  chords to `toggle`/`next`/`prev`/`like`/`mute`/`volume`/`seek` actions.
  `--learn` prints the chord each pedal sends, `--map` overrides the mapping.
- While listening, the pedal's chords are remapped to `F13`–`F19` per device with
  `hidutil`, so they no longer reach the frontmost app (Chrome opened its address
  bar on `Ctrl+K`). The mapping is restored on exit.
- `ytm browser login`: opens the private player profile in a visible window for a
  one-time sign-in, so it keeps its own session instead of a copy of Chrome's.
- `ytm doctor` reports the pedal helper and connected devices.

### Fixed

- The player no longer copies Chrome's cookies over a profile that already has a
  session. Google rotates those cookies, so the copy goes stale; re-injecting it
  logged a working player out and fell back to ad-supported YouTube.
- Sign-in detection now requires a real session (`SESSION_INDEX`, no "Sign back
  in" notice), so a dead session no longer looks ready.
- A profile with no consent cookie landed on `consent.youtube.com` instead of
  YouTube Music; a default `SOCS` cookie is injected with the import.

## 1.5.0 — 2026-12-04

### Added

- `ytm queue list` and `ytm queue add <query>`. Both use YouTube Music's own
  queue: `add` opens the search page, clicks the row's "Add to queue" action,
  and confirms the queue grew; `list` reads the player queue (including entries
  YouTube wraps as primary + counterparts). No parallel queue state.
- Queue output marks the current slot and shows title, artist/album and length.

### Notes

- Songs only. Queuing a whole album is not supported: the album page's header
  menu is not reachable in the headless viewport, and iterating the track rows
  also picks up "related" shelves.
- There is no play-next or queue-remove: the page's `queue.removeItem` is a
  no-op from script, and play-next would need the same menu with a different
  label.

## 1.4.0 — 2026-12-04

### Removed

- The `YTMBar` menu bar app, its `menubar/` sources and screenshots. macOS's
  Now Playing panel and media keys drive playback through Chrome's own media
  session, so a second controller was redundant.
- Nothing is installed into `/Applications` or `~/Applications` any more. If you
  installed 1.3.x, remove the old app:
  `sudo rm -rf /Applications/YTMBar.app ~/Applications/YTMBar.app`.

### Changed

- The release artifact is `ytm-<version>.pkg`. It installs `/usr/local/bin/ytm`
  plus a bundled Node runtime and single-file CLI in `/usr/local/libexec/ytm`,
  so no npm or Node is needed.
- Headless Chrome no longer disables `HardwareMediaKeyHandling`, restoring
  media-key and Now Playing control by the system.

## 1.3.1 — 2026-12-04

### Fixed

- The installed `ytm` command is a wrapper that looks for `YTMBar.app` in both
  `/Applications` and `~/Applications`, instead of a symlink to a hardcoded
  `/Applications` path. macOS relocates a package's app bundle into
  `~/Applications` when an older copy with the same bundle identifier exists,
  which left the symlink dangling and `ytm` unusable.
- The installer now replaces a stale `/usr/local/bin/ytm` rather than leaving a
  broken link behind.

## 1.3.0 — 2026-12-04

### Changed

- **No npm or Node needed to install.** `menubar/package.sh` now embeds a
  universal Node runtime and a single-file CLI bundle
  (`Contents/Resources/cli/{node,ytm.cjs,ytm}`) inside `YTMBar.app`, and
  produces a `.pkg` installer that puts the app in `/Applications` and links
  `ytm` into `/usr/local/bin`.
- The app launches the bundled CLI directly instead of going through a shell,
  and falls back to `ytm` on the PATH for source installs.
- Release assets are just `YTMBar-<version>.pkg`. The DMG, bare-app zip and CLI
  tarball are gone: a disk image cannot install a PATH entry, and the pkg makes
  the separate CLI package redundant.

### Added

- `esbuild` bundling of `dist/cli.js` into `ytm.cjs` (Node built-ins external),
  so the embedded CLI has no `node_modules`.

## 1.2.0 — 2026-12-04

### Added

- **Menu bar app (`YTMBar`)** in `menubar/`: a native AppKit/SwiftUI window that
  shells out to `ytm`. Album art, track/artist, draggable playhead, transport,
  like, and quit. No Dock icon, no dependencies.
- **Media keys and Control Center.** The app registers
  `MPRemoteCommandCenter`/`MPNowPlayingInfoCenter`, so play/pause, next and
  previous work from the keyboard and the Now Playing panel.
- **Launch at login**, toggled from the app's right-click menu
  (`SMAppService`, no System Settings required).
- **Keyboard control in the window:** space toggles play/pause, left/right
  arrows seek ∓5s, escape closes it.
- **Scrubbing**: drag the playhead to seek (throttled live seeks while dragging)
  or click to jump.
- **`ytm seek`**: seconds, `m:ss`, `h:mm:ss`, relative (`+15`/`-15`) and `50%`.
- **`ytm volume`**: 0-100, `up`/`down`, or relative (`+10`/`-10`); `now` reports
  volume and muted state plus the album art URL.
- **Tests and CI**: `npm test` covers the seek/time parser; GitHub Actions builds
  and tests on push and pull request.
- **Packaged releases**: tag pushes build and attach `YTMBar-<version>.dmg`,
  `YTMBar-<version>.zip` (universal) and `youtube-music-cli-<version>.tgz`,
  plus checksums. `menubar/package.sh` does the same locally.

### Changed

- Player control runs through a `TabBackend` interface, so the headless backend
  and the AppleScript tab backend share one async client.
- The player window is a borderless panel rather than `NSPopover`, because an
  auto-hidden menu bar made the popover jump to the screen origin.
- Menu bar icon has a fixed width and no longer jitters when playback state
  changes.
- The app has no volume slider on purpose: macOS output volume is the single
  volume stage.

## 1.1.0 — 2026-12-04

### Added

- **Headless player backend** (default) driving a private, windowless Chrome
  over the DevTools protocol, with its own persistent profile. No tab of your
  own is needed, and no new dependencies — the CDP client uses Node's built-in
  `WebSocket`.
- `--headless` / `--tab` flags and `YTM_BACKEND` to pick a backend.
- `ytm browser start|stop|status` for the headless player's lifecycle.

### Changed

- Player control is asynchronous, and the CLI releases its connection on exit
  instead of hanging.
- `ytm doctor` reports the backend and player state.
