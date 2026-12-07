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

Playback is an ordinary Chrome media session, so the macOS **Now Playing** panel
and the media keys (F8/F9, next/previous) control it — no companion menu bar app
is needed.

## Requirements

- macOS with Google Chrome installed and signed in to
  <https://music.youtube.com> at least once
- YouTube Music Premium (for downloads)
- Node.js 22+ only for a source install; the installer bundles its own runtime
  (the CLI uses the built-in `WebSocket` and `node:sqlite`)
- Only for `--tab`: Chrome setting **View → Developer → Allow JavaScript from
  Apple Events**

## Install

Prebuilt artifacts are attached to every
[release](https://github.com/RonHouben/youtube-music-cli/releases):

| Asset | What it is |
| --- | --- |
| `ytm-<version>.pkg` | Installs `ytm` in `/usr/local/bin`, with a bundled Node runtime and single-file CLI in `/usr/local/libexec/ytm`. No npm, no Node needed. |

GitHub still adds its generated "Source code" archives to every release; those
are not installable.

### From a release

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
ytm next | prev
ytm now
ytm tui                        # full-screen player with a live audio visualizer
ytm like | unlike
ytm mute | unmute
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
ytm download status

ytm browser start | stop | status   # headless player lifecycle
ytm browser login              # sign the private profile in once
ytm doctor

ytm listen                    # foot pedal (Vidami Blue) → playback
ytm listen --learn            # print the chord each pedal sends
```

Add `--json` before or after the command for machine-readable output:

```bash
ytm now --json
ytm library albums --json
```

## TUI

`ytm tui` takes over the terminal with a full-screen player: the current track
and progress across the top, the player queue down the right, and an animated
stage in the middle — a spinning record, a spectrum fed by the real audio, and
drifting smoke and notes. Colour follows `COLORTERM`/`TERM` (truecolor, 256 or
16 colours; `NO_COLOR` disables it).

```bash
ytm tui                # 12 fps
ytm tui --fps 20       # smoother
ytm tui --no-queue     # single-pane layout
```

| Key | Action |
| --- | --- |
| `space` | play / pause |
| `n` / `p` | next / previous track |
| `←` / `→` | seek −5s / +5s |
| `m` | mute / unmute |
| `l` | like / unlike |
| `s` / `r` | shuffle / cycle repeat |
| `j` / `k` | move in the queue |
| `enter` | play the selected queue item |
| `q` | quit |

The visualizer reads the page's `<video>` element through a WebAudio analyser
injected into Chrome, so the spectrum is the actual mix rather than an
animation. Nothing is logged or uploaded. When the audio element isn't reachable
(casting to another device, or the tap is blocked) the stage falls back to a
quiet idle: the record keeps turning, the spectrum sits flat. If the player is
signed out or the connection stalls, the TUI stays up, keeps the last track on
screen and shows a banner — it reconnects on its own.

It needs a real terminal (`isatty`); use `--tab` or the default headless backend
like any other command.

## Foot pedal (Vidami Blue)

The Vidami Blue is a Bluetooth HID keyboard, not a media remote: its pedals send
key chords (`Ctrl+[` / `Ctrl+K` / `Ctrl+]` in one mode, `Ctrl+.` / `Ctrl+/` /
`Ctrl+P` in another). YouTube Music ignores those, which is why the pedal appears
unsupported.

`ytm listen` reads the pedal's raw HID reports and maps each chord to a player
action, so the pedal works with the headless player, with another app in front,
and without any window open:

```bash
ytm listen                 # left=prev, middle=play/pause, right=next
ytm listen --learn         # press a pedal; prints the chord it sends
ytm listen --map "ctrl+[=prev,ctrl+k=toggle,ctrl+]=next"
```

Actions: `toggle`, `play`, `pause`, `next`, `prev`, `like`, `unlike`, `mute`,
`unmute`, `seek_forward`, `seek_back`.

While it runs, `ytm listen` also remaps that device's keys to `F13`–`F19` with
`hidutil`, so chords like `Ctrl+K` never reach the frontmost app (in Chrome that
would open the address bar) — it reads the original chord from the device and
restores the mapping on exit. Match a different device with `--device <name>`;
`--no-remap` leaves the chords visible to other apps.

macOS requires **Input Monitoring** for the terminal (System Settings → Privacy &
Security → Input Monitoring). The helper is built by `npm run build:native`
(Xcode command line tools) and is included in the `.pkg`. `ytm doctor` reports the
helper path and connected pedal.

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
  it works whether the player is playing or paused. `ytm now --json` also reports
  `volume` (the media element's level, read-only), `muted` and the album art URL
  (`thumbnail`).
- Session cookies are read from the Chrome profile (`YTM_CHROME_PROFILE` to
  override) when the private profile is empty. Because Google rotates those
  cookies, a copied session goes stale: if the player reports it is not signed in
  (or you hear ads on a Premium account), run `ytm browser login` once and sign
  in in the window it opens. From then on the profile keeps its own session, and
  `ytm` stops overwriting it with Chrome's copy.
- Downloads remain device/profile-specific; they do not sync to other devices.
- Headless playback is the same ad-supported player, so a free account still
  hears ads; a Premium account only stays ad-free while the private profile is
  signed in.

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
scripts/             packaging (CLI .pkg with an embedded Node runtime)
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
