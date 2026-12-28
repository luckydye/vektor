import { join } from "node:path";

const outdir = join(import.meta.dir, "../src/services/cloudflare/shell");

const { success, logs } = await Bun.build({
  entrypoints: [Bun.resolveSync("just-bash/browser", import.meta.dir)],
  outdir,
  naming: "just-bash.mjs",
  target: "node",
  external: ["node:*"],
  minify: true,
});
if (!success) throw new AggregateError(logs, "The shell could not be bundled");
