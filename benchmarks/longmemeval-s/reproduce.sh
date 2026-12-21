#!/bin/bash
# Run the LongMemEval-S harness with the settings behind the published 85.0% result.
#
# As written this can no longer reproduce that result: see the retired-model check
# below and "Status of this result" in README.md.
#
# Requires: ANTHROPIC_API_KEY, VOYAGE_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_KEY
# Optional: source from .env at repo root.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO_ROOT"

# The harness has claude-sonnet-4-5-20250929 fixed as its judge (JUDGE_MODEL) and this
# script passes it as the default reader. Anthropic retired that model on its own API
# on 2026-11-30 (https://platform.claude.com/docs/en/about-claude/model-deprecations),
# and requests to a retired model fail. The harness drops a question whose reader or
# judge call fails instead of stopping, so a run started now would seed about 75K
# memories, embed up to 10,000 of them, lose every question, and overwrite the
# checked-in misc/scripts/.longmemeval-cache/results_s.json with an empty result.
if [ "${LME_ALLOW_RETIRED_MODEL:-}" != "1" ]; then
  cat >&2 <<'MSG'
This run would fail: the judge and default reader, claude-sonnet-4-5-20250929, was
retired on the Anthropic API on 2026-11-30, and the harness has that model fixed.

The published result (85.0%, 425/500) can still be checked from results.json in this
folder. A run with a different judge or reader is a new measurement, not a
reproduction of it.

To run anyway (for example through a gateway that still serves the model, or after
changing JUDGE_MODEL in misc/scripts/longmemeval-benchmark.ts and --reader-model in
this script), set LME_ALLOW_RETIRED_MODEL=1.
MSG
  exit 1
fi

# Load .env if present and not already in environment.
if [ -z "${ANTHROPIC_API_KEY:-}" ] && [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  source .env
  set +a
fi

# Voyage is used both for embeddings (via EMBEDDING_API_KEY) and reranking.
export EMBEDDING_API_KEY="${EMBEDDING_API_KEY:-${VOYAGE_API_KEY:-}}"
export EMBEDDING_PROVIDER="${EMBEDDING_PROVIDER:-voyage}"

for var in ANTHROPIC_API_KEY VOYAGE_API_KEY SUPABASE_URL SUPABASE_SERVICE_KEY; do
  if [ -z "${!var:-}" ]; then
    echo "Missing required env var: $var" >&2
    exit 1
  fi
done

# The harness imports the built @clude/brain package, and a fresh checkout has no dist/.
if [ ! -f packages/brain/dist/sdk/index.js ]; then
  echo "Building @clude/brain and the workspace packages it depends on..."
  pnpm --filter "@clude/brain..." build
fi

# The harness derives the benchmark wallet from the first 10 letters and digits of the
# run ID, so the default is a 10-digit UTC timestamp (YYMMDDHHMM).
RUN_ID="${1:-$(date -u +%y%m%d%H%M)}"
echo "=== LongMemEval-S run ==="
echo "Run ID: $RUN_ID"
echo "Reader: Opus 4.7 (hard categories) + Sonnet 4.5 (rest)"
echo "Judge:  Sonnet 4.5 (the harness's own judge prompt)"
echo ""

# --rerank takes a provider name. --reader-model sets the default reader; the harness
# routes the hard categories to Opus 4.7 itself. The judge model is fixed in the
# harness (JUDGE_MODEL), so there is no judge flag.
cd misc/scripts
exec npx tsx longmemeval-benchmark.ts \
  --variant s \
  --run-id "$RUN_ID" \
  --skip-cleanup \
  --rerank voyage \
  --concurrency 4 \
  --batch-sleep 1500 \
  --reader-model claude-sonnet-4-5-20250929
