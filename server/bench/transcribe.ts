#!/usr/bin/env bun
/**
 * Measures the transcription pipeline that the editor actually uses:
 * decode -> resample -> trim -> worker IPC -> Parakeet -> text.
 *
 *   VEKTOR_TRANSCRIBE_BIN=... VEKTOR_TRANSCRIBE_MODEL=... \
 *     bun run bench/transcribe.ts --audio samples/jfk.wav --audio /tmp/de.wav --runs 3
 *
 * Add `--http` to also go through the `POST /api/v1/transcribe` handler, which
 * adds body buffering and JSON serialisation on top of the engine.
 */
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ApiContext } from "#api/server/types.ts";
import type { Platform } from "#platform/platform.ts";
import { decodeRecording } from "#transcribe/audio.ts";
import { createTranscriber } from "#transcribe/engine.ts";

const args = process.argv.slice(2);
const audioPaths: string[] = [];
const runs = numberOption("--runs", 3);
const sampleRateOverride = numberOption("--rate", 0);
const viaHttp = args.includes("--http");

for (let i = 0; i < args.length; i++) {
  if (args[i] === "--audio" && args[i + 1]) audioPaths.push(args[++i]!);
}

if (audioPaths.length === 0) {
  console.error(
    "usage: bun run bench/transcribe.ts --audio file.wav [--audio …] [--runs N] [--http]",
  );
  process.exit(1);
}

const transcriber = createTranscriber();
if (!transcriber.available) {
  console.error(
    "configure VEKTOR_TRANSCRIBE_BIN/MODEL (parakeet) or VEKTOR_TRANSCRIBE_TSTT_BIN/MODEL (tstt) first",
  );
  process.exit(1);
}

function numberOption(name: string, fallback: number): number {
  const index = args.indexOf(name);
  if (index === -1 || !args[index + 1]) return fallback;
  const value = Number(args[index + 1]);
  return Number.isFinite(value) ? value : fallback;
}

/** Feed one file through the platform transcriber (no HTTP). */
async function measureEngine(path: string, run: number) {
  const decoded = decodeFile(path);
  const started = performance.now();
  const result = await transcriber.transcribe(decoded);
  const wall = performance.now() - started;
  console.log(
    [
      basename(path).padEnd(28),
      `run ${run + 1}`,
      `${String(result.durationMs).padStart(7)} ms audio`,
      `${String(Math.round(wall)).padStart(6)} ms wall`,
      `${(wall / Math.max(1, result.durationMs)).toFixed(2).padStart(5)} RTF`,
      JSON.stringify(result.text.slice(0, 60)),
    ].join("  "),
  );
  return wall;
}

/** Same audio, but through the API handler so body parsing is included. */
async function measureHttp(path: string, run: number) {
  // Imported lazily: the route module pulls in the core addon, which only
  // exists in a built checkout, while the engine path works anywhere.
  const { POST: transcribeRoute } = await import("#api/routes/transcribe.ts");
  const bytes = new Uint8Array(readFileSync(path));
  const platform = { transcriber } as Platform;
  const context = {
    req: new Request("http://localhost/api/v1/transcribe?sampleRate=16000", {
      method: "POST",
      body: bytes,
      headers: { "Content-Type": "audio/pcm" },
    }),
    var: { user: { id: "bench" }, platform },
  } as unknown as ApiContext;

  const started = performance.now();
  const response = await transcribeRoute(context);
  const body = (await response.json()) as { text?: string; processingMs?: number };
  const wall = performance.now() - started;
  console.log(
    [
      basename(path).padEnd(28),
      `run ${run + 1}`,
      `${String(body.processingMs ?? 0).padStart(7)} ms engine`,
      `${String(Math.round(wall)).padStart(6)} ms http`,
      `${String(response.status).padStart(4)} status`,
      JSON.stringify((body.text ?? "").slice(0, 60)),
    ].join("  "),
  );
  return wall;
}

function decodeFile(path: string) {
  const bytes = new Uint8Array(readFileSync(path));
  return decodeRecording(bytes, sampleRateOverride || 16_000);
}

console.log(
  `model: ${transcriber.model}  mode: ${viaHttp ? "api handler" : "engine"}  runs: ${runs}`,
);

for (const path of audioPaths) {
  const coldStart = performance.now();
  await measureEngine(path, 0);
  console.log(
    `  (first call, including model load: ${Math.round(performance.now() - coldStart)} ms)`,
  );
  for (let run = 1; run < runs; run++) {
    await measureEngine(path, run);
  }
  if (viaHttp) {
    for (let run = 0; run < runs; run++) {
      await measureHttp(path, run);
    }
  }
}

// The worker keeps the model resident; ask it to exit so the bench terminates.
process.exit(0);
