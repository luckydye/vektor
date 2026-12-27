import type { ModuleParser } from "#services/services.ts";
import { __wbg_reset_state, initSync, parseJsModule } from "./wasm/exec.js";
import execModule from "./wasm/exec_bg.wasm";

export const wasmModuleParser: ModuleParser = {
  /** Starts over afterwards: WebAssembly memory never shrinks, and a crash leaves it broken. */
  async parse(source) {
    initSync({ module: execModule });
    try {
      return JSON.parse(parseJsModule(source));
    } finally {
      __wbg_reset_state();
    }
  },
};
