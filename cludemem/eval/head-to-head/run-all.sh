#!/usr/bin/env bash
# The whole comparison in one go. README.md explains the results.
#
# It does what the machine allows. The three local models need an NVIDIA GPU with 24 GB, 60 GB of
# free disk, and Debian or Ubuntu. Claude Haiku and the judge need OPENROUTER_API_KEY. With both, it
# does everything. With one of them, it does that half, and another machine can do the rest.
#
#   export CLUDEMEM_GGUF=...        our model's 8-bit file: a path, an https:// or a gs:// address
#   export OPENROUTER_API_KEY=...   for Claude Haiku and the judge
#   export CLUDE_API_KEY=clk_...    optional: test on your own conversations too
#   export SPEND=yes                optional: pay the judge. Without it, the script stops at the price
#   nohup bash cludemem/eval/head-to-head/run-all.sh > run-all.log 2>&1 &
#
# If it stops, run it again. Finished work is kept.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
export WORK_DIR="${WORK_DIR:-$HERE/work}"
MODELS="$WORK_DIR/models"
OWN="$WORK_DIR/own/conversations.jsonl"
export PATH="$HOME/.local/bin:$PATH"
mkdir -p "$MODELS"

say() { printf '\n== %s\n' "$*"; }
stop() { echo "$*" >&2; exit 1; }
compare() { npx -y tsx@4 "$HERE/run.ts" "$@"; }
quietly() { "$@" > "$WORK_DIR/last-step.log" 2>&1 || { tail -n 20 "$WORK_DIR/last-step.log" >&2; stop "That step failed: $1 $2"; }; }

GPU=
! command -v nvidia-smi > /dev/null || GPU=yes
KEY="${OPENROUTER_API_KEY:+yes}"
[ "${SPEND:-}" = yes ] || SPEND=
case "$GPU/$KEY" in
  yes/yes) who=ours,gemma,memreader,haiku ;;
  yes/) who=ours,gemma,memreader ;;
  /yes) who=haiku ;;
  *) stop "This needs an NVIDIA GPU for the local models, OPENROUTER_API_KEY for Claude Haiku and the judge, or both." ;;
esac
if [ -z "$KEY" ] && [ -n "${CLUDE_API_KEY:-}$(ls "$OWN" 2> /dev/null)" ] && [ ! -s "$WORK_DIR/results/own/capture.haiku.jsonl" ]; then
  stop "Your own conversations need Haiku's notes first. Run this on the machine with OPENROUTER_API_KEY, then copy its results and own folders into $WORK_DIR."
fi

say "Tools"
node -e 'process.exit(process.versions.node.split(".")[0] < 20 ? 1 : 0)' 2> /dev/null || {
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
  sudo apt-get install -y nodejs
}

# One exact version of a public repository: owner/name, folder, commit or tag.
repo() {
  if [ -d "$2/.git" ] && git -C "$2" rev-parse -q --verify HEAD > /dev/null; then return; fi
  git init -q "$2"
  git -C "$2" fetch -q --depth 1 "https://github.com/$1" "$3"
  git -C "$2" checkout -q FETCH_HEAD
}
repo MemTensor/HaluMem "$WORK_DIR/halumem" d653749586bfc7d13f5b68e8851f52155b5b1650

have() { ollama show "$1" > /dev/null 2>&1; }

local_models() {
  command -v ollama > /dev/null || curl -fsSL https://ollama.com/install.sh | sh
  command -v uv > /dev/null || curl -fsSL https://astral.sh/uv/install.sh | sh

  # Our own Ollama, beside any that is already running: same room to read and write for every model.
  export OLLAMA_HOST=127.0.0.1:11435 LOCAL_URL=http://127.0.0.1:11435/v1
  OLLAMA_MODELS="$WORK_DIR/ollama" OLLAMA_NUM_PARALLEL=4 OLLAMA_CONTEXT_LENGTH=16384 OLLAMA_KEEP_ALIVE=30m \
    ollama serve > "$WORK_DIR/ollama.log" 2>&1 &
  SERVER=$!
  trap 'kill $SERVER 2> /dev/null || true' EXIT
  until curl -fs "http://$OLLAMA_HOST/api/version" > /dev/null; do
    kill -0 $SERVER 2> /dev/null || stop "Ollama did not start. See $WORK_DIR/ollama.log"
    sleep 1
  done

  if ! have cludemem-e4b; then
    say "CludeMem"
    file="$MODELS/cludemem-e4b.gguf"
    if [ ! -s "$file" ]; then
      case "${CLUDEMEM_GGUF:-}" in
        '') stop "Set CLUDEMEM_GGUF to our model's 8-bit file." ;;
        gs://*) gcloud storage cp "$CLUDEMEM_GGUF" "$file.part" && mv "$file.part" "$file" ;;
        https://*) curl -fsSL --retry 5 -C - -o "$file.part" "$CLUDEMEM_GGUF" && mv "$file.part" "$file" ;;
        *) ln -sf "$(realpath "$CLUDEMEM_GGUF")" "$file" ;;
      esac
    fi
    sed "s#^FROM .*#FROM $file#" "$HERE/../../packaging/Modelfile" > "$MODELS/cludemem.Modelfile"
    quietly ollama create cludemem-e4b -f "$MODELS/cludemem.Modelfile"
  fi
  grep -q '^RENDERER gemma4' <<< "$(ollama show --modelfile cludemem-e4b)" ||
    stop "Ollama does not see that CludeMem is a Gemma 4 model, so it would lay out the questions wrongly. Update Ollama."

  if ! have gemma4:e4b-it-q8_0; then
    say "Plain Gemma"
    quietly ollama pull gemma4:e4b-it-q8_0
  fi

  if ! have memreader-4b; then
    say "MemReader"
    quietly uvx --from huggingface_hub hf download IAAR-Shanghai/MemReader-4B-thinking \
      --revision 3fcb57e5653ec5d733eea4df61f4b339d4ac0e92 --local-dir "$MODELS/memreader"
    # The llama.cpp version this Ollama generation is built on.
    repo ggml-org/llama.cpp "$WORK_DIR/llama.cpp" b13494
    quietly uv run --no-project --python 3.12 --index-strategy unsafe-best-match \
      --with-requirements "$WORK_DIR/llama.cpp/requirements/requirements-convert_hf_to_gguf.txt" \
      python "$WORK_DIR/llama.cpp/convert_hf_to_gguf.py" "$MODELS/memreader" --outtype q8_0 --outfile "$MODELS/memreader-4b.gguf"
    # Ollama does not know this model's chat layout by itself. prompts.ts writes the tools into the first message.
    cat > "$MODELS/memreader.Modelfile" << EOF
FROM $MODELS/memreader-4b.gguf
TEMPLATE """{{- range .Messages }}<|im_start|>{{ if eq .Role "tool" }}user
<tool_response>
{{ .Content }}
</tool_response>{{ else }}{{ .Role }}
{{ .Content }}{{ end }}<|im_end|>
{{ end }}<|im_start|>assistant
"""
PARAMETER stop <|im_end|>
PARAMETER top_k 20
EOF
    quietly ollama create memreader-4b -f "$MODELS/memreader.Modelfile"
  fi
  for m in cludemem-e4b gemma4:e4b-it-q8_0 memreader-4b; do echo "$m: $(ollama show "$m" | awk '/quantization/ { print $2 }')"; done
}
if [ -n "$GPU" ]; then local_models; fi

say "Trial: two conversations and five questions for each model"
compare capture halumem --try --only "$who"
compare update halumem --try --only "$who"

say "HaluMem"
compare capture halumem --only "$who"
compare update halumem --only "$who"

if [ -n "${CLUDE_API_KEY:-}" ] && [ ! -s "$OWN" ]; then
  say "Fetching your own conversations"
  compare fetch --name "${CLUDE_NAME:-the user}"
fi
if [ -s "$OWN" ]; then
  say "Your own conversations"
  compare capture own --only "$who"
  compare update own --only "$who"
fi

if [ -n "$KEY" ]; then
  say "Scores"
  compare judge halumem ${SPEND:+--yes}
  [ ! -s "$OWN" ] || compare judge own ${SPEND:+--yes}
fi
compare report

if [ -z "$GPU" ]; then say "If the local models have not run yet: copy $WORK_DIR/results and $WORK_DIR/own to a machine with a GPU and run this there."; fi
if [ -z "$KEY" ]; then say "The local models are done. Copy $WORK_DIR/results and $WORK_DIR/own to a machine with OPENROUTER_API_KEY and run this there."; fi
if [ -n "$KEY" ] && [ -z "$SPEND" ]; then say "The judge has not been paid, so the first job has no scores yet. To pay it, run this again with SPEND=yes."; fi
