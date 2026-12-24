import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The package's import map as Bun resolves it, without the conditions of other runtimes. */
export function subpathImports(packageDir = APP_ROOT): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const imports: Record<string, string | { default: string }> = pkg.imports ?? {};
  return Object.fromEntries(
    Object.entries(imports).map(([specifier, target]) => [
      specifier,
      typeof target === "string" ? target : target.default,
    ]),
  );
}

export interface ViteAlias {
  find: string | RegExp;
  replacement: string;
}

function aliasEntries(
  specifier: string,
  absolute: string,
): ViteAlias {
  if (!specifier.includes("*")) {
    return { find: specifier, replacement: absolute };
  }
  const prefix = specifier.slice(0, specifier.indexOf("*"));
  return {
    find: new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(.*)$`),
    replacement: absolute.replace("*", "$1"),
  };
}

function workspacePackageAliases(): ViteAlias[] {
  return ["agent", "canvas"].flatMap((name) => {
    const packageDir = resolve(APP_ROOT, "..", "packages", name);
    return Object.entries(subpathImports(packageDir))
      .sort(([a], [b]) => b.length - a.length)
      .map(([specifier, target]) =>
        aliasEntries(specifier, resolve(packageDir, target)),
      );
  });
}

export function viteAliases(): ViteAlias[] {
  const serverAliases = Object.entries(subpathImports())
    .sort(([a], [b]) => b.length - a.length)
    .map(([specifier, target]) => aliasEntries(specifier, resolve(APP_ROOT, target)));
  return [...workspacePackageAliases(), ...serverAliases];
}
