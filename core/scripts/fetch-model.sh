#!/usr/bin/env bash
# Downloads the pinned embedding model that the `local-embeddings` feature compiles in.
set -euo pipefail

revision=c32e6154d1bb7a0e47c5e745fd895e7700f44385
base="https://huggingface.co/Qdrant/bge-small-en-v1.5-onnx-Q/resolve/$revision"
cd "$(dirname "$0")/.."
mkdir -p models

for file in config.json model_optimized.onnx special_tokens_map.json tokenizer.json tokenizer_config.json; do
  [ -f "models/$file" ] && continue
  echo "[core] downloading $file"
  curl --fail --silent --show-error --location --retry 5 \
    ${HF_TOKEN:+--header "Authorization: Bearer $HF_TOKEN"} \
    --output "models/$file.part" "$base/$file"
  mv "models/$file.part" "models/$file"
done
