#!/usr/bin/env bash
# Builds the long-lived Parakeet worker against a whisper.cpp checkout.
#
#   WHISPER_CPP=/path/to/whisper.cpp ./build.sh
#
# The checkout must already be built (`cmake -B build && cmake --build build`),
# because we link against libparakeet and its ggml backends.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
whisper_cpp="${WHISPER_CPP:-}"

if [[ -z "$whisper_cpp" ]]; then
  echo "set WHISPER_CPP to a built whisper.cpp checkout" >&2
  exit 1
fi

if [[ ! -f "$whisper_cpp/include/parakeet.h" ]]; then
  echo "$whisper_cpp does not look like whisper.cpp (include/parakeet.h missing)" >&2
  exit 1
fi

libs=("$whisper_cpp/build/bin")

c++ -O2 -std=c++17 \
  -I "$whisper_cpp/include" \
  -I "$whisper_cpp/ggml/include" \
  "$here/worker.cpp" \
  -o "$here/transcribe-worker" \
  -L "${libs[0]}" -lparakeet -lggml -lggml-base -lggml-cpu \
  -Wl,-rpath,"${libs[0]}"

echo "built $here/transcribe-worker"
