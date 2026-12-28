import { join } from "node:path";
import { compileWasm } from "#native/build-wasm.ts";

await Bun.write(
  join(import.meta.dir, "../../src/services/cloudflare/wasm/exec.wasm"),
  Bun.file(await compileWasm(import.meta.dir)),
);
