# Transcribe worker

`worker.cpp` is a tiny long-lived process around whisper.cpp's `libparakeet`.
It exists so the server can keep the Parakeet TDT 0.6B v3 model resident and
answer in ~0.25 s for a 3 s clip, instead of paying a ~1 s model load on every
dictation.

Protocol (little-endian, stdin/stdout):

```
request : u32 sample_count, then sample_count * f32   # mono, 16 kHz, -1..1
response: u32 byte_length,  then byte_length * utf-8  # transcript
```

`u32 0` on stdin asks the worker to exit. The worker prints `ready\n` on
stdout once the model is loaded.

## Build

```bash
# whisper.cpp with parakeet support, already built
git clone https://github.com/ggml-org/whisper.cpp
cmake -B whisper.cpp/build -S whisper.cpp && cmake --build whisper.cpp/build -j

WHISPER_CPP=$PWD/whisper.cpp ./build.sh
```

## Point Vektor at it

```bash
export VEKTOR_TRANSCRIBE_BIN=$PWD/server/native/transcribe/worker/transcribe-worker
export VEKTOR_TRANSCRIBE_MODEL=$PWD/whisper.cpp/models/ggml-parakeet-tdt-0.6b-v3-q8_0.bin
# optional
export VEKTOR_TRANSCRIBE_THREADS=4
export VEKTOR_TRANSCRIBE_IDLE_MS=300000     # unload the model when idle
export VEKTOR_TRANSCRIBE_MAX_SECONDS=300
```

The model is [NVIDIA Parakeet TDT 0.6B v3](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3),
quantised to q8_0 (~670 MB), CC-BY-4.0. Surface the attribution in
Settings → About wherever it ships enabled.

## tstt instead of Parakeet

`VEKTOR_TRANSCRIBE_ENGINE=tstt` swaps the server backend for
[spelabs-ai/tstt](https://github.com/spelabs-ai/tstt), which is far faster and
smaller but runs one language per model. The same model can also run in the
browser, with no server binary at all; see `server/docs/transcribe.md`
("On device"). That document also covers the converter patch needed for the
2021 `stt_<lang>_conformer_ctc_large` checkpoints (German, Spanish, French,
Italian, ...), whose WordPiece vocabulary tstt does not join natively.

## Why not a napi module yet

`server/native/*` addons (embedding, image, exec) are the right long-term home
and will expose the same C API in-process. A worker process avoids a Rust
toolchain and a full C++ rebuild of whisper.cpp inside the release pipeline
while the feature is being validated; the server-side interface
(`platform.transcriber`) does not care which of the two is behind it.
