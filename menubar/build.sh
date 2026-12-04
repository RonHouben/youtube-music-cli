#!/bin/bash
# Builds YTMBar.app from a single Swift file. No Xcode project, no dependencies.
# Usage: menubar/build.sh [output .app path]
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
app="${1:-$HOME/Applications/YTMBar.app}"
binary="$app/Contents/MacOS/YTMBar"

mkdir -p "$app/Contents/MacOS"
cp "$here/Info.plist" "$app/Contents/Info.plist"

swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos13.0" \
  -framework AppKit \
  -o "$binary" \
  "$here/Sources/main.swift"

# Ad-hoc signature: enough for a locally built app to launch cleanly.
codesign --force --sign - "$app" >/dev/null 2>&1 || true

echo "built $app"
