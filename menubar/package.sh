#!/bin/bash
# Packages release artifacts:
#   YTMBar-<version>.pkg  app + CLI, installs to /Applications and puts `ytm` on
#                         the PATH. Self-contained: the app carries its own Node
#                         runtime and a bundled CLI, so users need no npm/Node.
#   YTMBar-<version>.zip  the app bundle alone (drag to Applications).
#
# Usage: menubar/package.sh [version] [output directory]
#   YTM_NODE_BIN=/path/to/node  node binary to embed (default: node on PATH;
#                               CI passes a universal arm64+x86_64 build).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
version="${1:-$(node -p "require('$root/package.json').version")}"
out="${2:-$root/dist-release}"
node_bin="${YTM_NODE_BIN:-$(command -v node)}"

[ -x "$node_bin" ] || { echo "node binary not found: $node_bin" >&2; exit 1; }
(cd "$root" && npm run build >/dev/null)

mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

app="$work/YTMBar.app"
YTM_ARCHS="arm64 x86_64" "$here/build.sh" "$app" >/dev/null
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $version" "$app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${version//./}" "$app/Contents/Info.plist"

# --- embedded CLI ------------------------------------------------------------
cli="$app/Contents/Resources/cli"
mkdir -p "$cli"
cp "$node_bin" "$cli/node"
chmod +x "$cli/node"

"$root/node_modules/.bin/esbuild" "$root/dist/cli.js" \
  --bundle --platform=node --format=cjs --target=node22 \
  --external:node:* \
  --outfile="$cli/ytm.cjs" >/dev/null

# Resolves its own symlink, so /usr/local/bin/ytm can point at this file and
# keep working while the app stays where the installer placed it.
cat > "$cli/ytm" <<'SH'
#!/bin/sh
target="$0"
while [ -L "$target" ]; do
  link=$(readlink "$target")
  case $link in
    /*) target="$link" ;;
    *) target="$(dirname "$target")/$link" ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$target")" && pwd -P)
exec "$dir/node" "$dir/ytm.cjs" "$@"
SH
chmod +x "$cli/ytm"

# Nested Mach-O first, then the bundle that seals it.
codesign --force --sign - "$cli/node" >/dev/null 2>&1 || true
codesign --force --sign - "$app" >/dev/null 2>&1 || true

# --- zip: the bare app -------------------------------------------------------
rm -f "$out/YTMBar-$version.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/YTMBar-$version.zip"

# --- pkg: app + `ytm` on PATH ------------------------------------------------
payload="$work/payload"
mkdir -p "$payload/Applications"
cp -R "$app" "$payload/Applications/"

mkdir -p "$work/scripts"
cat > "$work/scripts/postinstall" <<'SH'
#!/bin/sh
# Put the bundled CLI on the PATH; it execs the Node runtime inside the app.
set -e
mkdir -p /usr/local/bin
ln -sf "/Applications/YTMBar.app/Contents/Resources/cli/ytm" /usr/local/bin/ytm
exit 0
SH
chmod +x "$work/scripts/postinstall"

rm -f "$out/YTMBar-$version.pkg"
pkgbuild \
  --root "$payload" \
  --scripts "$work/scripts" \
  --identifier com.ronhouben.ytmbar \
  --version "$version" \
  --install-location / \
  "$out/YTMBar-$version.pkg" >/dev/null

echo "packaged:"
ls -lh "$out/YTMBar-$version.pkg" "$out/YTMBar-$version.zip" | awk '{print "  " $9 " (" $5 ")"}'
