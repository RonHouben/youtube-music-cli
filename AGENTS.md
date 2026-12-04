# youtube-music-cli

`ytm` is a TypeScript CLI that controls the YouTube Music client signed in to
Chrome: playback, library, playlists, search, and the offline downloads library.

This file is the agent-facing entry point (`AGENTS.md`). The full portable skill
is at `skills/youtube-music/SKILL.md` (Agent Skills format: `name` +
`description` frontmatter and Markdown body).

## Ground rules

- Run `ytm doctor` first if anything fails.
- Prefer `--json` when you need to parse output.
- Quote album/playlist names with spaces or apostrophes as one argument.
- The YouTube Music tab must be open in Chrome.
- Download commands bring that tab to the front (menus render only when visible).
- There is no seek or absolute-volume command: the current player exposes no
  media element. Do not promise those.
- Exit code 1 plus a line starting with `error:` means failure.

## Quick reference

```bash
ytm play "Giant Steps"            # song
ytm play --album "Kind Of Blue"   # album
ytm pause | resume | toggle | next | prev | now
ytm like | unlike | mute | unmute | shuffle on | repeat all

ytm search "cool jazz" --kind albums --json
ytm library albums --json
ytm album tracks|state|download|remove|play "Chet Baker Sings"
ytm playlist list | play "Jazz" | tracks "Jazz"

ytm download missing --dry-run
ytm download missing --limit 10
ytm download status
ytm doctor
```

## Intent mapping

- "play X" → `ytm play "X"`; if the user means an album, add `--album`.
- "play my <album>" → `ytm album play "<album>"` (library, not catalog).
- "what's playing?" → `ytm now --json`.
- "download everything missing" → dry-run first, report the count, then run it
  and report the stats.
- "is <album> downloaded?" → `ytm album state "<album>"`.

## Layout

```
src/        CLI implementation
skills/     portable AI skill(s)
README.md   user documentation
```
