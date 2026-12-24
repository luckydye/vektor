import { join } from "node:path";
import { $ } from "bun";

const target = "wasm32-unknown-unknown";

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

  const manifest = Bun.TOML.parse(await Bun.file(join(crate, "Cargo.toml")).text()) as {
    package: { name: string };
  };
  const built = `${manifest.package.name.replaceAll("-", "_")}.wasm`;
  await $`cargo build --release --locked --target ${target}`.cwd(crate);
  await $`wasm-bindgen --target web ${flags} --out-dir ${outDir} --out-name ${outName} ${join(crate, "target", target, "release", built)}`;
}
