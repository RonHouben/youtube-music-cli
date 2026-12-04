#!/bin/bash
# Builds YTMBar.app from a single Swift file. No Xcode project, no dependencies.
# Usage: menubar/build.sh [output .app path]
#   YTM_ARCHS="arm64 x86_64" builds a universal binary.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
app="${1:-$HOME/Applications/YTMBar.app}"
binary="$app/Contents/MacOS/YTMBar"
archs="${YTM_ARCHS:-$(uname -m)}"

mkdir -p "$app/Contents/MacOS"
cp "$here/Info.plist" "$app/Contents/Info.plist"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

slices=()
for arch in $archs; do
  slice="$work/YTMBar-$arch"
  swiftc -O -swift-version 5 \
    -target "$arch-apple-macos13.0" \
    -framework AppKit \
    -o "$slice" \
    "$here/Sources/main.swift"
  slices+=("$slice")
done

if [ "${#slices[@]}" -eq 1 ]; then
  cp "${slices[0]}" "$binary"
else
  lipo -create "${slices[@]}" -output "$binary"
fi

# Ad-hoc signature: enough for a locally built app to launch cleanly.
codesign --force --sign - "$app" >/dev/null 2>&1 || true

echo "built $app (${archs// /, })"
