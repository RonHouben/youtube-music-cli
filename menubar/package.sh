#!/bin/bash
# Packages release artifacts: YTMBar-<version>.zip and YTMBar-<version>.dmg,
# built universal (arm64 + x86_64).
# Usage: menubar/package.sh [version] [output directory]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
version="${1:-$(node -p "require('$here/../package.json').version")}"
out="${2:-$here/../dist-release}"

mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

app="$work/YTMBar.app"
YTM_ARCHS="arm64 x86_64" "$here/build.sh" "$app" >/dev/null

# Stamp the bundle version, so the download matches the release tag.
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${version//./}" "$app/Contents/Info.plist"

cat > "$work/INSTALL.txt" <<'TXT'
YTMBar @VERSION@
==============

1. Drag YTMBar.app to Applications.
2. Open it. The music-note icon appears in the menu bar; click it for the player.

The app is not notarised (it is ad-hoc signed), so the first launch may be
blocked by Gatekeeper. If macOS refuses to open it, either:

  - right-click YTMBar.app and choose Open, then Open again, or
  - run: xattr -dr com.apple.quarantine /Applications/YTMBar.app

YTMBar drives the "ytm" command-line tool, which must be on your PATH:

  npm install -g <the youtube-music-cli-@VERSION@.tgz attached to this release>

Requirements: macOS 13+, Google Chrome signed in to https://music.youtube.com.
The app stores nothing itself; playback runs through the CLI's private headless
Chrome.
TXT
# The heredoc is quoted so nothing in the prose is expanded; fill in the version.
sed -i '' "s/@VERSION@/$version/g" "$work/INSTALL.txt"

# --- zip (keep the bundle intact for drag-and-drop or scp) -------------------
rm -f "$out/YTMBar-$version.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/YTMBar-$version.zip"

# --- dmg (Applications symlink for drag-to-install) --------------------------
dmg="$work/dmg"
mkdir -p "$dmg"
cp -R "$app" "$dmg/"
cp "$work/INSTALL.txt" "$dmg/"
ln -s /Applications "$dmg/Applications"

rm -f "$out/YTMBar-$version.dmg"
hdiutil create \
  -volname "YTMBar $version" \
  -srcfolder "$dmg" \
  -ov -format UDZO \
  "$out/YTMBar-$version.dmg" >/dev/null

echo "packaged:"
ls -lh "$out/YTMBar-$version.zip" "$out/YTMBar-$version.dmg" | awk '{print "  " $9 " (" $5 ")"}'
