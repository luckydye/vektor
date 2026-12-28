import { join } from "node:path";
import { $ } from "bun";

const target = "wasm32-unknown-unknown";

/** Compiles a crate to WebAssembly and returns where the module is. */
export async function compileWasm(crate: string): Promise<string> {
  const manifest = Bun.TOML.parse(await Bun.file(join(crate, "Cargo.toml")).text()) as {
    package: { name: string };
  };
  await $`cargo build --release --locked --target ${target}`.cwd(crate);
  const built = `${manifest.package.name.replaceAll("-", "_")}.wasm`;
  return join(crate, "target", target, "release", built);
}

/** Compiles a crate to WebAssembly and generates the JavaScript that calls it. */
export async function buildWasm(options: {
  crate: string;
  outDir: string;
  outName: string;
  flags?: string[];
}): Promise<void> {
  const { crate, outDir, outName, flags = [] } = options;
  const { package: packages } = Bun.TOML.parse(
    await Bun.file(join(crate, "Cargo.lock")).text(),
  ) as { package: { name: string; version: string }[] };
  const wanted = packages.find(({ name }) => name === "wasm-bindgen")?.version;
  const installed = (await $`wasm-bindgen --version`.text()).trim().split(" ")[1];
  if (installed !== wanted) {
    throw new Error(
      `[native-wasm] wasm-bindgen ${installed} is installed, but ${crate} needs ${wanted}`,
    );
  }

  await $`wasm-bindgen --target web ${flags} --out-dir ${outDir} --out-name ${outName} ${await compileWasm(crate)}`;
}
