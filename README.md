# youtube-music-cli

A TypeScript CLI to control the YouTube Music client that is signed in to your
Chrome profile: play, pause, library, playlists, search, and the offline
downloads library.

No extension, no MCP server, no screenshots. The CLI drives the real YouTube
Music web client and uses the library API through `youtubei.js`.

## How it works

`ytm` ships two interchangeable player backends:

| Backend | Flag | What it drives |
| --- | --- | --- |
| `headless` (default) | `--headless` | A private, windowless Chrome started by `ytm` |
| `tab` | `--tab` | The YouTube Music tab in the Chrome you already have open |

Both drive the same web player, so playback, library and download behaviour are
identical. Choose once with `YTM_BACKEND=headless|tab`, or per command with the
flag above.

The headless backend is the default because it needs no open tab and no visible
window. It keeps its own persistent profile at
`~/Library/Application Support/ytm/headless`, so you stay signed in, and on first
use it imports your YouTube cookies from Chrome (decrypted with the Keychain
"Chrome Safe Storage" item). It runs as a separate Chrome process: no Dock icon
and nothing in `/Applications`.

Search and library reads go through the YouTube API using those same cookies, so
they never need a browser at all.

## Requirements

- macOS with Google Chrome installed and signed in to
  <https://music.youtube.com> at least once
- YouTube Music Premium (for downloads)
- Node.js 22+ only for a source install or the CLI tarball; the packaged app
  ships its own Node runtime (uses the built-in `WebSocket` and `node:sqlite`)
- macOS 13+ for the menu bar app's launch-at-login item (`SMAppService`)
- Only for `--tab`: Chrome setting **View → Developer → Allow JavaScript from
  Apple Events**

## Install

Prebuilt artifacts are attached to every
[release](https://github.com/RonHouben/youtube-music-cli/releases):

| Asset | What it is |
| --- | --- |
| `YTMBar-<version>.pkg` | The installer. App in `/Applications` plus `ytm` on your PATH, with its own Node runtime and bundled CLI — no npm, no Node needed. |

GitHub still adds its generated "Source code" archives to every release; those
are not installable.

### From a release

```bash
# ...or just double-click the .pkg
sudo installer -pkg YTMBar-<version>.pkg -target /
```

The package is self-contained: the app carries its own universal Node runtime
and a bundled copy of the CLI, and `/usr/local/bin/ytm` is a symlink into the app
bundle. Nothing is downloaded at install time and no `npm` is involved.

The build is ad-hoc signed, not notarised (that needs a paid Apple Developer
account). macOS therefore refuses a freshly downloaded installer with "Apple
could not verify …", and recent versions no longer offer an Open button for
`.pkg` files. Clear the quarantine flag, then open it:

```bash
xattr -d com.apple.quarantine YTMBar-<version>.pkg
open YTMBar-<version>.pkg        # or: sudo installer -pkg YTMBar-<version>.pkg -target /
```

Files installed by the package carry no quarantine flag, so the app itself
launches normally afterwards.

If an older `YTMBar.app` with the same bundle identifier already exists (for
example a source build in `~/Applications`), macOS relocates the package's app
into that copy instead of `/Applications`. Remove the old copy first if you
want it in `/Applications`; `ytm` works with either location.

Uninstall:

```bash
sudo rm -rf /Applications/YTMBar.app /usr/local/bin/ytm
```

### From source

```bash
git clone https://github.com/RonHouben/youtube-music-cli
cd youtube-music-cli
npm install
npm run build
npm link          # puts `ytm` on your PATH
menubar/build.sh  # builds ~/Applications/YTMBar.app
```

## Commands

```bash
ytm play "Giant Steps"          # search and play a song
ytm play --album "Kind Of Blue" # play an album
ytm pause | resume | toggle
ytm next | prev
ytm now
ytm like | unlike
ytm mute | unmute
ytm volume [0-100|+10|-10|up|down]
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

ytm download missing [--dry-run] [--limit N]
ytm download status

ytm browser start | stop | status   # headless player lifecycle
ytm doctor
```

Add `--json` before or after the command for machine-readable output:

```bash
ytm now --json
ytm library albums --json
```

## Notes

- With the default headless backend there is nothing to open. `ytm browser start`
  warms the player up in the background; `ytm browser stop` quits it. The player
  keeps running between commands, so music continues after the CLI exits.
- `ytm browser status` reports the port (9333), profile, page and sign-in state.
  `YTM_HEADLESS_PORT` and `YTM_HEADLESS_PROFILE` override the port and profile.
- In `--tab` mode the YouTube Music tab must stay open in Chrome, and download
  commands bring it to the front because album action menus only render in a
  visible tab. The headless backend has no such constraint.
- Playback is driven through the player bar buttons. `ytm seek` sets the media
  element's `currentTime` (accepting seconds, `m:ss`, `+15`/`-15`, or `50%`), so
  it works whether the player is playing or paused. Volume is set the same way
  (`ytm volume`), so it does not move YouTube's own volume slider. `ytm now
  --json` also reports `volume`, `muted` and the album art URL (`thumbnail`).
- Session cookies are read from the Chrome profile (`YTM_CHROME_PROFILE` to
  override). Sign in to <https://music.youtube.com> in Chrome once if the
  headless player reports it is not signed in.
- Downloads remain device/profile-specific; they do not sync to other devices.
- Headless playback is the same ad-supported player, so a free account still
  hears ads.

## Menu bar app (YTMBar)

![YTMBar](docs/ytmbar.png)

`menubar/` builds a tiny native AppKit menu-bar app that shells out to `ytm`, so
you can play, pause, skip and scroll through a track without a terminal.

```bash
menubar/build.sh                 # builds ~/Applications/YTMBar.app
open ~/Applications/YTMBar.app
```

- One Swift file, no dependencies, no Dock icon (`LSUIElement`), ~200 KB.
- The window is a borderless panel, not `NSPopover`: with an auto-hidden menu
  bar the status item's window slides off-screen and `NSPopover` re-anchors to
  the screen origin, which made it jump to the top-left after a transport click.
- Click the status icon for a popover with album art, track and artist, a
  playhead with elapsed/total time, Previous / Play-Pause / Next, a Like
  heart, and Quit. Drag the playhead to scrub (it updates the player while you
  drag) or click it to jump. The status icon is a note while playing, a pause
  glyph while paused, and a crossed-out speaker when muted.
- No volume control on purpose: loudness is macOS output volume, so there is one
  stage instead of the player's volume stacked underneath it. `ytm volume` and
  `ytm mute` still exist for scripting.
- Space toggles play/pause while the window is open, left/right arrows seek
  ∓5s, and Escape closes it. The window takes keyboard focus when it opens so
  those keys reach it.
- Media keys (play/pause, next, previous) and the Now Playing panel are wired up
  through `MPRemoteCommandCenter`, with title, artist, album, artwork and
  position. The headless Chrome is launched with `HardwareMediaKeyHandling`
  disabled so it does not also consume those keys.
- Right-click the status icon for **Launch at Login** (`SMAppService`) and Quit.
- If `ytm` fails, the footer shows the first `error:` line instead of silently
  going blank.
- `YTMBar --preview out.png [--dark]` renders the window offscreen to a PNG,
  which is handy for tweaking the layout without a GUI session.
- It polls `ytm now --json` every 2s and runs `ytm toggle|prev|next|mute|volume`
  for the controls, so it always reflects whatever the CLI does.
- `YTM_BIN=/path/to/ytm` overrides which binary it calls. By default it uses
  the CLI bundled in `YTMBar.app/Contents/Resources/cli` (launched directly),
  falling back to `ytm` on the PATH via a login shell, so nvm installs work.
- Start at login: System Settings → General → Login Items → add YTMBar.

## Layout

```
src/
  chrome-cookies.ts  Chrome cookie decryption (Keychain + AES)
  cdp.ts             headless backend: Chrome lifecycle + DevTools protocol
  bridge.ts          tab backend: AppleScript → execute javascript
  api.ts             youtubei.js / ytmusic-api wrappers
  client.ts          playback + download actions (async, backend-agnostic)
  time.ts            seek/time parsing (unit tested)
  cli.ts             commander entrypoint
menubar/             YTMBar menu-bar app (Swift, built by build.sh)
docs/                screenshots
.github/workflows/   CI (build + tests)
skills/youtube-music/SKILL.md   portable agent skill
AGENTS.md            cross-agent entry point
CHANGELOG.md         release notes
```

## Development

```bash
npm run build        # tsc
npm test             # node:test via tsx
menubar/build.sh     # builds ~/Applications/YTMBar.app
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
