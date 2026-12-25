#!/bin/bash
# Builds the pages into web/dist. From there `cargo build` packs them into the program.
# Vercel runs this file by itself before it compiles.
set -euo pipefail
cd "$(dirname "$0")/web"
npm ci --no-audit --no-fund
node build.mjs
