#!/bin/bash
# Builds the CLI and runs the Linux cookie/Chrome smoke test.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"

(cd "$root" && npm run build >/dev/null)
exec node "$root/scripts/verify-linux.mjs"
