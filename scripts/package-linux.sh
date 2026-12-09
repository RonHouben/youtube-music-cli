#!/bin/bash
# Builds the Linux CLI archive:
#   ytm-<version>-linux-<arch>.tar.gz
# containing bin/ytm plus a bundled Node runtime and single-file CLI in
# libexec/ytm, so users need no npm/Node.
#
# Usage: scripts/package-linux.sh [version] [output directory]
#   YTM_NODE_BIN=/path/to/node  node binary to embed (default: node on PATH)
#   YTM_TARGET_ARCH=x64|arm64  archive label (default: this machine's arch)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
version="${1:-$(node -p "require('$root/package.json').version")}"
out="${2:-$root/dist-release}"
node_bin="${YTM_NODE_BIN:-$(command -v node)}"

[ -x "$node_bin" ] || { echo "node binary not found: $node_bin" >&2; exit 1; }

arch="${YTM_TARGET_ARCH:-$(uname -m)}"
case "$arch" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
esac

(cd "$root" && npm run build >/dev/null)

mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

pkg="$work/ytm"
lib="$pkg/libexec/ytm"
bin="$pkg/bin"
mkdir -p "$lib" "$bin"

cp "$node_bin" "$lib/node"
chmod 755 "$lib/node"

"$root/node_modules/.bin/esbuild" "$root/dist/cli.js" \
  --bundle --platform=node --format=cjs --target=node22 \
  --external:node:* \
  --outfile="$lib/ytm.cjs" >/dev/null

cat > "$bin/ytm" <<'SH'
#!/bin/sh
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$here/../libexec/ytm/node" "$here/../libexec/ytm/ytm.cjs" "$@"
SH
chmod 755 "$bin/ytm"

name="ytm-$version-linux-$arch"
tar -C "$work" -czf "$out/$name.tar.gz" ytm

echo "packaged:"
ls -lh "$out/$name.tar.gz" | awk '{print "  " $9 " (" $5 ")"}'
