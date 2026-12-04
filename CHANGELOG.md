# Changelog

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
