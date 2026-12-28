import type { ModuleParser } from "#services/services.ts";
import { ExecEngine } from "./execEngine.ts";

export const wasmModuleParser: ModuleParser = {
  parse: async (source) => (await ExecEngine.open()).parseModule(source),
};
