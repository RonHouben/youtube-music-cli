#!/bin/bash
# Builds the CLI installer:
#   ytm-<version>.pkg  installs /usr/local/bin/ytm plus a bundled Node runtime
#                      and single-file CLI in /usr/local/libexec/ytm, so users
#                      need no npm/Node.
#
# Usage: scripts/package-cli.sh [version] [output directory]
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

payload="$work/payload"
lib="$payload/usr/local/libexec/ytm"
bin="$payload/usr/local/bin"
mkdir -p "$lib" "$bin"

cp "$node_bin" "$lib/node"
chmod 755 "$lib/node"

# Foot-pedal support (Vidami Blue) needs a small HID reader next to the bundle.
if command -v swiftc >/dev/null 2>&1; then
  swiftc -O "$root/native/hid-listen.swift" -o "$lib/hid-listen"
  chmod 755 "$lib/hid-listen"
  codesign --force --sign - "$lib/hid-listen" >/dev/null 2>&1 || true
else
  echo "warning: swiftc not found; building without foot-pedal support" >&2
fi

"$root/node_modules/.bin/esbuild" "$root/dist/cli.js" \
  --bundle --platform=node --format=cjs --target=node22 \
  --external:node:* \
  --outfile="$lib/ytm.cjs" >/dev/null

cat > "$bin/ytm" <<'SH'
#!/bin/sh
exec /usr/local/libexec/ytm/node /usr/local/libexec/ytm/ytm.cjs "$@"
SH
chmod 755 "$bin/ytm"

# Ad-hoc sign the embedded runtime so the tool launches cleanly.
codesign --force --sign - "$lib/node" >/dev/null 2>&1 || true

# Drop extended attributes so pkgbuild does not emit AppleDouble ._ files.
xattr -cr "$payload" 2>/dev/null || true

rm -f "$out/ytm-$version.pkg"
pkgbuild \
  --root "$payload" \
  --identifier com.ronhouben.ytm \
  --version "$version" \
  --install-location / \
  "$out/ytm-$version.pkg" >/dev/null

echo "packaged:"
ls -lh "$out/ytm-$version.pkg" | awk '{print "  " $9 " (" $5 ")"}'
