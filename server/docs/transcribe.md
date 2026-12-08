# Voice input

Dictation for the document editor: `Mod`+`Shift`+`Space` starts recording,
the same shortcut (or `Enter`) stops and inserts the transcript, `Escape`
discards the take. The text arrives as one transaction, so a single undo
removes it.

Recording happens in the browser, inference happens on the server. That keeps
the web bundle free of a 670 MB model and gives the desktop and mobile shells
the same code path through their webviews.

## Pieces

| File | Role |
| --- | --- |
| `src/transcribe/capture.ts` | `getUserMedia` + `AudioWorklet`, mono downmix, resample to 16 kHz, silence trim, `POST` |
| `src/transcribe/audio.ts` | PCM/WAV codecs, resampling, silence trimming (shared with the server) |
| `src/editor/extensions/VoiceInput.ts` | Tiptap extension, shortcut, status pill, single-transaction insert |
| `src/api/routes/transcribe.ts` | `POST /api/v1/transcribe` |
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
`native/transcribe/README.md`. Without both variables the extension is not
registered, the button never appears and the route answers `503` — so a
plain `docker compose up` keeps working unchanged.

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
| Model | parakeet-tdt-0.6b-v3 q8, ~670 MB | parakeet-tdt_ctc-110m q8, 117 MB |
| Languages | 25 European, incl. German | English only |
| 66 s English clip, 4 threads | 14–16 s (RTF 0.21) | 0.61 s (RTF 0.009) |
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
VEKTOR_TRANSCRIBE_TSTT_MODEL=/srv/models/accurate.q8.tstt
```

It is the better choice for English-only deployments and roughly 20× faster
with a seventh of the memory. It cannot read German (or any other non-English
audio), and it cannot currently convert the multilingual 0.6B checkpoint: its
front end is fixed at 80 mel bins and its TDT predictor assumes a single LSTM
layer, while that model uses 128 bins and two. Keep Parakeet for multilingual
spaces.

## Known limits

- **English/German punctuation and casing** come from Parakeet's own
  formatting. It does not restore punctuation the model did not hear; a
  post-processing pass is a separate feature.
- **No streaming yet.** Text appears when the take stops. Moonshine v2 in a Web
  Worker is the candidate for word-by-word live text; it would not replace the
  server path, only supplement it.
- **Silence trimming is RMS-based**, not VAD. Silero VAD would cut mid-sentence
  pauses and is a worthwhile follow-up before enabling long recordings by
  default.
- **Desktop and mobile microphones** need platform permissions that are not
  wired up yet: `desktop/Info.plist` lacks `NSMicrophoneUsageDescription`,
  `VektorActivity.java` lacks `onPermissionRequest` and `RECORD_AUDIO`, and
  wry needs `with_permission_handler` for WKWebView.
