import { join } from "node:path";
import { $ } from "bun";

const here = import.meta.dir;
const target = "wasm32-unknown-unknown";

const locked = Bun.TOML.parse(await Bun.file(join(here, "Cargo.lock")).text()) as {
  package: { name: string; version: string }[];
};
const wanted = locked.package.find(({ name }) => name === "wasm-bindgen")?.version;
const installed = (await $`wasm-bindgen --version`.text()).trim().split(" ")[1];
if (installed !== wanted) {
  throw new Error(
    `[native-core-wasm] wasm-bindgen ${installed} is installed, but the crate needs ${wanted}`,
  );
}

await $`cargo build --release --locked --target ${target}`.cwd(here);
await $`wasm-bindgen --target web --out-dir ${join(here, "../../src/core/wasm")} --out-name core ${join(here, "target", target, "release/vektor_core_wasm.wasm")}`;
