import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const appDir = join(import.meta.dir, "..");

/** Turns the client build's manifest into a module, for runtimes without a file system. */
export async function generateClientManifestModule(): Promise<void> {
  const manifest = await readFile(
    join(appDir, "dist/client/.vite/manifest.json"),
    "utf-8",
  );
  const output = join(appDir, "generated/client-manifest.ts");
  await mkdir(dirname(output), { recursive: true });
  await writeFile(
    output,
    [
      "// Generated from the client build. Do not edit.",
      "// @ts-nocheck",
      `export const clientManifest: Record<string, { file: string; css?: string[]; imports?: string[] }> = ${manifest.trim()};`,
      "",
    ].join("\n"),
  );
}

if (import.meta.main) await generateClientManifestModule();
