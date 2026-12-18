#!/bin/sh
# Rebuild the vendored runtime from a deepseek-harness checkout.
# usage: scripts/dsh-vendor/rebuild.sh <dsh-checkout>   (needs Node >=24.22.3 and pnpm on PATH)
set -eu
DSH="$1"
cd "$(dirname "$0")/../.."
python3 scripts/dsh-vendor/prune.py "$DSH" | head -1
python3 scripts/dsh-vendor/assemble.py "$DSH"
python3 scripts/dsh-vendor/gen-rows.py
python3 scripts/dsh-vendor/seed-lock.py "$DSH"
pnpm install --lockfile-only
pnpm install --frozen-lockfile
(cd runtime && pnpm exec tsx scripts/generate-typert.ts)
(cd runtime && node --max-old-space-size=8192 ../node_modules/typescript/bin/tsc -b tsconfig.host.json)
(cd runtime && ../node_modules/.bin/tsdown --config-loader native)
