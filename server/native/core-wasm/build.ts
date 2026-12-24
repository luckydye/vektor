import { join } from "node:path";
import { buildWasm } from "#native/build-wasm.ts";

await buildWasm({
  crate: import.meta.dir,
  outDir: join(import.meta.dir, "../../src/core/wasm"),
  outName: "core",
});
