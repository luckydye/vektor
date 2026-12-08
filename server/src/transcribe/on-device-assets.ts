import { statSync } from "node:fs";
import { basename } from "node:path";
import { config } from "#config";

/**
 * Model files the editor can run in the browser instead of sending audio to
 * the server.
 *
 * tstt is a small C engine that compiles to WebAssembly and transcribes on the
 * user's own CPU. It needs two files: the engine (`tstt-lib-simd128.wasm`, ~130
 * KB) and a converted NeMo checkpoint (`*.q8.tstt`, 14–124 MB). Both are
 * served from the deployment, never from a third party, so enabling this only
 * means pointing Vektor at files on disk.
 */
export interface OnDeviceModel {
  /** Absolute path of the `.wasm` engine. */
  wasmPath: string;
  /** Absolute path of the `.tstt` model. */
  modelPath: string;
  /** File name of the model, shown in the editor. */
  model: string;
  /** Primary language subtag the model was trained on, e.g. `de`. */
  language: string;
  modelBytes: number;
  /** Changes when either file changes, so the browser cache is busted. */
  version: string;
}

/** Primary language subtag (`de-DE` -> `de`), or `null` when unset. */
export function primaryLanguage(value: string | undefined): string | null {
  const tag = value?.trim().toLowerCase();
  if (!tag) return null;
  return tag.split(/[-_]/)[0] || null;
}

/**
 * Reads the on-device configuration, or `null` when it is incomplete.
 *
 * Checked per request rather than cached: the paths are cheap to `stat`, and a
 * deployment can drop a new model in without a restart.
 */
export function onDeviceModel(): OnDeviceModel | null {
  const env = config();
  const wasmPath = env.TRANSCRIBE_TSTT_WASM?.trim();
  const modelPath = env.TRANSCRIBE_TSTT_MODEL?.trim();
  if (!wasmPath || !modelPath) return null;

  try {
    const wasm = statSync(wasmPath);
    const model = statSync(modelPath);
    if (!wasm.isFile() || !model.isFile()) return null;

    return {
      wasmPath,
      modelPath,
      model: basename(modelPath),
      language: primaryLanguage(env.TRANSCRIBE_TSTT_LANGUAGE) ?? "en",
      modelBytes: model.size,
      version: `${model.size.toString(36)}-${Math.round(model.mtimeMs).toString(36)}`,
    };
  } catch {
    return null;
  }
}
