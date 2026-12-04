# youtube-music-cli

A TypeScript CLI to control the YouTube Music client that is signed in to your
Chrome profile: play, pause, library, playlists, search, and the offline
downloads library.

No extension, no MCP server, no screenshots. The CLI talks to the YouTube Music
web client through Chrome's AppleScript JavaScript bridge and to the library API
through `youtubei.js`.

## Requirements

- macOS with Google Chrome signed in to <https://music.youtube.com>
- YouTube Music Premium (for downloads)
- Node.js 20+
- Chrome setting **View → Developer → Allow JavaScript from Apple Events**

## Install

```bash
cd ~/code/private/youtube-music-cli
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
ytm like | unlike
ytm mute | unmute
ytm shuffle [on|off]
ytm repeat off|all|one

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
ytm doctor
```

Add `--json` before or after the command for machine-readable output:

```bash
ytm now --json
ytm library albums --json
```

## Notes

- The YouTube Music tab must stay open in Chrome. If it is closed, open
  <https://music.youtube.com> once.
- Playback is driven through the player bar buttons. The current player does not
  expose a media element, so `seek` and absolute volume are not available.
- Download commands bring the YouTube Music tab to the front, because the album
  action menus only render in a visible tab. `download missing` holds focus while
  it runs.
- Session cookies are read from the Chrome profile (`YTM_CHROME_PROFILE` to
  override), decrypted with the Keychain "Chrome Safe Storage" item.
- Downloads remain device/profile-specific; they do not sync to other devices.

## Layout

```
src/
  chrome-cookies.ts  Chrome cookie decryption (Keychain + AES)
  bridge.ts          AppleScript → execute javascript
  api.ts             youtubei.js / ytmusic-api wrappers
  client.ts          playback + download actions
  cli.ts             commander entrypoint
skills/youtube-music/SKILL.md   portable agent skill
AGENTS.md                      cross-agent entry point
```

## AI skill (portable)

`skills/youtube-music/SKILL.md` follows the Agent Skills format (frontmatter
`name` + `description`, then a Markdown body). It is client-agnostic: point any
agent at that file, or let it discover the `skills/` directory.

`AGENTS.md` at the repo root is the short, cross-agent entry point.

Nothing in the skill is tied to a specific agent runtime.
