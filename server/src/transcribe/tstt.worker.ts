// Runs tstt in a Web Worker so that model loading and decoding never block the
// editor. The engine and the model are fetched from this deployment (see
// /api/v1/transcribe/on-device); nothing leaves the browser.
import { TsttWasm } from "./vendor/tstt-wasm.js";

type InitMessage = {
  type: "init";
  wasmUrl: string;
  modelUrl: string;
  modelBytes: number;
};

type TranscribeMessage = {
  type: "transcribe";
  id: number;
  samples: Float32Array;
};

type Message = InitMessage | TranscribeMessage;

/** The slice of `DedicatedWorkerGlobalScope` this file uses (DOM lib types the global as `Window`). */
interface WorkerScope {
  postMessage(message: unknown): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent<Message>) => void,
  ): void;
}

const scope = self as unknown as WorkerScope;

let engine: InstanceType<typeof TsttWasm> | null = null;
let loading: Promise<void> | null = null;
let queue: Promise<void> = Promise.resolve();

function post(message: unknown): void {
  scope.postMessage(message);
}

async function fetchBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`could not fetch ${url} (${response.status})`);
  return response.arrayBuffer();
}

/**
 * Download the model straight into the wasm heap.
 *
 * `tstt-wasm` can reserve the destination up front and load it in place, so the
 * 124 MB model is never held twice (once as a JS ArrayBuffer, once in wasm).
 */
async function loadModel(
  instance: InstanceType<typeof TsttWasm>,
  url: string,
  expectedBytes: number,
): Promise<void> {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) throw new Error(`could not fetch ${url} (${response.status})`);
  if (!response.body) throw new Error("the model response has no body");

  const total = Number(response.headers.get("content-length")) || expectedBytes;
  if (!Number.isFinite(total) || total <= 0) throw new Error("unknown model size");

  const slot = instance.reserve(total);
  const reader = response.body.getReader();
  let written = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (written + value.byteLength > total) {
        throw new Error("the model is larger than announced");
      }
      instance.write(slot, written, value);
      written += value.byteLength;
      post({ type: "progress", loaded: written, total });
    }
  } catch (error) {
    instance.discard(slot);
    throw error;
  }

  if (written !== total) {
    instance.discard(slot);
    throw new Error("the model download was truncated");
  }

  instance.loadReserved(slot);
}

function init(message: InitMessage): void {
  loading = (async () => {
    const wasm = await fetchBytes(message.wasmUrl);
    const instance = await TsttWasm.create(wasm);
    await loadModel(instance, message.modelUrl, message.modelBytes);
    engine = instance;
    post({ type: "ready", info: instance.info() });
  })().catch((error: unknown) => {
    engine = null;
    post({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
    });
  });
}

function transcribe(message: TranscribeMessage): void {
  queue = queue.then(async () => {
    await loading;
    if (!engine) {
      post({
        type: "error",
        id: message.id,
        message: "the on-device model is not loaded",
      });
      return;
    }
    const started = performance.now();
    try {
      const text = engine.transcribe(message.samples);
      post({
        type: "result",
        id: message.id,
        text,
        processingMs: Math.round(performance.now() - started),
      });
    } catch (error) {
      post({
        type: "error",
        id: message.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

scope.addEventListener("message", (event) => {
  const message = event.data;
  if (message.type === "init" && !loading) {
    init(message);
  } else if (message.type === "transcribe") {
    transcribe(message);
  }
});
