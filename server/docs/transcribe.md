# Voice input

Dictation for the message composer: when the deployment offers a transcriber,
the composer footer shows a microphone button. Clicking it starts recording,
clicking it again stops the take and inserts the transcript at the caret, and
the status line shows the recording state with a running timer.

Recording happens in the browser. Inference runs either in the tab (tstt
compiled to WebAssembly, when the deployment offers a model) or on the server
(Parakeet/tstt, the default). Both paths produce the same response shape, so
the desktop and mobile shells keep one code path through their webviews.

## Pieces

| File | Role |
| --- | --- |
| `src/transcribe/capture.ts` | `getUserMedia` + `AudioWorklet`, mono downmix, resample to 16 kHz, silence trim, local or `POST` |
| `src/transcribe/audio.ts` | PCM/WAV codecs, resampling, silence trimming (shared with the server) |
| `src/transcribe/on-device.ts` | Loads the local model in a worker, prepares audio, falls back to the server |
| `src/transcribe/tstt.worker.ts` | Worker: streams the model into wasm, decodes one clip at a time |
| `src/transcribe/vendor/tstt-wasm.js` | Upstream tstt wasm binding (MIT, verbatim) |
| `src/transcribe/dictation.ts` | State machine: start/stop a take, transcribe, hand over the text |
| `src/components/ChatComposer.tsx` | Wires the controller to the composer's mic button and toast errors |
| `src/components/composer/hearth-composer.js` | Mic button, recording state in the status line, caret insert |
| `src/api/routes/transcribe.ts` | `POST /api/v1/transcribe` |
| `src/api/routes/transcribe/on-device*.ts` | Model description and asset delivery |
| `src/transcribe/local.ts` | Warm Parakeet worker, request queue, idle unload |
| `native/transcribe/worker/worker.cpp` | Long-lived process around whisper.cpp's `libparakeet` |

## Server setup

```bash
VEKTOR_TRANSCRIBE_BIN=/srv/vektor/transcribe-worker
VEKTOR_TRANSCRIBE_MODEL=/srv/models/ggml-parakeet-tdt-0.6b-v3-q8_0.bin
# optional
VEKTOR_TRANSCRIBE_THREADS=4
VEKTOR_TRANSCRIBE_IDLE_MS=300000
VEKTOR_TRANSCRIBE_MAX_SECONDS=300
```

Build the worker and fetch the model as described in
`native/transcribe/README.md`. Without a configured engine (server binary or
on-device model) the button never appears on the composer and the route
answers `503` — so a plain `docker compose up` keeps working unchanged.
Measured on a 4 vCPU VM without a GPU (`bench/transcribe.ts`):

| audio | first call (model load) | warm | RTF |
| --- | --- | --- | --- |
| 2.75 s German | 1.8 s | 0.25 s | 0.09 |
| 11 s English | 1.0 s | 0.96 s | 0.09 |
| 2.75 s at 48 kHz input | 1.2 s | 0.25 s | 0.09 |

One worker serves one request at a time; concurrent dictation queues. The model
is unloaded after `VEKTOR_TRANSCRIBE_IDLE_MS` (5 min) to give ~750 MB RSS back.

## API

`POST /api/v1/transcribe`

- Body: raw **16-bit little-endian PCM, mono**, or a 16-bit WAV file.
- Query: `sampleRate` (default `16000`), optional `language` hint.
- Auth: any signed-in user (the endpoint is not space-scoped).
- Limit: 10 MB body, `VEKTOR_TRANSCRIBE_MAX_SECONDS` of speech.

```bash
curl -sS -X POST "$VEKTOR/transcribe" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: audio/pcm" \
  --data-binary @recording.raw
```

```json
{
  "text": "Alles hat ein Ende, nur die Wurst hat zwei.",
  "language": "de",
  "durationMs": 2752,
  "processingMs": 249,
  "model": "ggml-parakeet-tdt-0.6b-v3-q8_0.bin"
}
```

## Backends

`VEKTOR_TRANSCRIBE_ENGINE` picks the engine; when unset, whichever one is
configured is used, and Parakeet wins if both are.

| | Parakeet (whisper.cpp) | tstt |
| --- | --- | --- |
| Model | parakeet-tdt-0.6b-v3 q8, ~670 MB | one NeMo checkpoint per language, 14–124 MB |
| Languages | 25 European, incl. German | one per model; English and the `stt_<lang>_conformer_ctc_large` family (de, es, fr, it, …) |
| 66 s English clip, 4 threads | 14–16 s (RTF 0.21) | 0.61 s (RTF 0.009) |
| 2.75 s German clip, 4 threads | 0.25 s warm (RTF 0.09) | 0.03 s (RTF 0.01) |
| 11 s English clip | ~1.0 s warm | ~0.10 s |
| Resident memory | ~750 MB (worker kept warm) | ~130–170 MB (process per request) |
| Model load | ~1.4 s, paid once per worker | ~20 ms, paid per request |
| Punctuation/casing | from the model | from the model |

Both are measured on a 4 vCPU VM without a GPU with `bench/transcribe.ts`.

tstt is a ~350 KB MIT-licensed C99 engine. Its model loads so fast that a
process per request is fine, so there is no worker to supervise:

```bash
VEKTOR_TRANSCRIBE_ENGINE=tstt
VEKTOR_TRANSCRIBE_TSTT_BIN=/srv/vektor/tstt
VEKTOR_TRANSCRIBE_TSTT_MODEL=/srv/models/de.q8.tstt
VEKTOR_TRANSCRIBE_TSTT_LANGUAGE=de
```

It is roughly 20× faster than Parakeet with a seventh of the memory. The
trade-off is coverage: **one model is one language**. The English checkpoints
and the 2021 `stt_de`/`stt_es`/`stt_fr`/`stt_it_conformer_ctc_large` family
convert; the multilingual 0.6B checkpoint does not, because its front end uses
128 mel bins (tstt implements 80) and its TDT predictor two LSTM layers (tstt
assumes one). Keep Parakeet for spaces that genuinely mix languages.

### German (and the 2021 Conformer checkpoints)

Those checkpoints use a WordPiece-style vocabulary (`##` continuations) where
the newer ones use SentencePiece (`▁` word starts). The engine joins pieces as
SentencePiece, so the converter rewrites the vocabulary. Apply
`native/transcribe/tstt-wordpiece-vocab.patch` to the tstt clone (it adds
`--detok`, and `auto` does the right thing) before converting:

```bash
git clone https://github.com/spelabs-ai/tstt && cd tstt
git apply /path/to/vektor/server/native/transcribe/tstt-wordpiece-vocab.patch

curl -fL https://huggingface.co/nvidia/stt_de_conformer_ctc_large/resolve/main/stt_de_conformer_ctc_large.nemo \
  -o models/de.nemo && mkdir -p models/de && tar -xf models/de.nemo -C models/de
.venv/bin/python tools/convert.py models/de models/de.q8.tstt --quant q8 --fold-ln
```

The result is 124 MB, transcribes the 2.75 s German sample correctly on this
4 vCPU box (0.03 s native, 0.83 s in wasm), and emits no punctuation because
the checkpoint was not trained with any.

## On device

tstt also compiles to WebAssembly. When `VEKTOR_TRANSCRIBE_TSTT_WASM` and
`VEKTOR_TRANSCRIBE_TSTT_MODEL` are set, the composer downloads the engine
(130 KB) and the model once, caches them, and transcribes in a Web Worker: the
audio never leaves the tab. `VEKTOR_TRANSCRIBE_TSTT_LANGUAGE` (default `en`)
tells the client which language the model covers.

```bash
# ready-made assets from the tstt v0.2.0 release (the tag the binding is vendored from)
curl -fL -o /srv/vektor/tstt-lib-simd128.wasm \
  https://raw.githubusercontent.com/spelabs-ai/tstt/v0.2.0/web/wasm/tstt-lib-simd128.wasm
curl -fL -o /srv/models/accurate.q8.tstt \
  https://github.com/spelabs-ai/tstt/releases/download/v0.2.0/accurate.q8.tstt

# then point Vektor at both files; no native binary is needed for this path
VEKTOR_TRANSCRIBE_TSTT_WASM=/srv/vektor/tstt-lib-simd128.wasm
VEKTOR_TRANSCRIBE_TSTT_MODEL=/srv/models/accurate.q8.tstt
VEKTOR_TRANSCRIBE_TSTT_LANGUAGE=en
```

To build the engine instead, run `make wasm` in the tstt checkout (needs clang with
the wasm32 target, `wasm-ld` and a WASI sysroot; see its `docs/WASM.md`). The
`tiny.q8.tstt` model (14 MB) is also on the release if the 117 MB accurate model
is too large.

- `GET /api/v1/transcribe/on-device` describes the model;
  `/on-device/wasm` and `/on-device/model` serve the files with an immutable,
  versioned cache key. Both need a signed-in user.
- The composer starts the download when recording starts, so the network time
  overlaps the take. A 124 MB model is ~1 s on localhost and is cached by the
  browser afterwards.
- The local path is only used when the browser language (or the dictation
  controller's `language` option) matches the model's primary subtag. Otherwise — and on
  any wasm, worker or model error — the take goes to `POST
  /api/v1/transcribe` as before. German browsers with an English model, and
  vice versa, keep working through the server.
- Only the single-threaded build is shipped. The `-mt` build is faster (3.3 s
  instead of 8.4 s for 66 s of audio here) but needs `SharedArrayBuffer`, which
  needs COOP/COEP headers and would break OAuth popups.
- Measured in Chromium on the same 4 vCPU VM: 2.75 s German in 0.83 s
  (RTF 0.30), 66 s English in 8.4 s (RTF 0.13), ~130 MB of wasm heap for the
  110M/124 MB models. Wasm is ~5× slower than native but still 3–8× faster
  than real time.


## Known limits

- **Punctuation and casing** come from the model. Parakeet v3 formats both;
  tstt's English checkpoints mostly do; the 2021 German/Spanish/... checkpoints
  emit lower-case words without punctuation. A post-processing pass is a
  separate feature.
- **No streaming yet.** Text appears when the take stops. The on-device model
  could re-decode the current utterance every few hundred milliseconds (tstt's
  own demo does), but that needs a segmenter and a second worker protocol.
- **Silence trimming is RMS-based**, not VAD. Silero VAD would respect
  mid-sentence pauses and is a worthwhile follow-up before enabling long
  recordings by default.
- **Desktop and mobile microphones**: `desktop/Info.plist` has
  `NSMicrophoneUsageDescription`, Android has `RECORD_AUDIO` plus a
  `WebChromeClient.onPermissionRequest` grant, but wry on WKWebView still needs
  `with_permission_handler` before macOS/iOS builds can record.
