import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function subpathImports(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(APP_ROOT, "package.json"), "utf8"));
  return pkg.imports ?? {};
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
    const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    return Object.entries(pkg.imports ?? {})
      .sort(([a], [b]) => b.length - a.length)
      .map(([specifier, target]) =>
        aliasEntries(specifier, resolve(packageDir, String(target))),
      );
  });
}

export function viteAliases(): ViteAlias[] {
  const serverAliases = Object.entries(subpathImports())
    .sort(([a], [b]) => b.length - a.length)
    .map(([specifier, target]) => aliasEntries(specifier, resolve(APP_ROOT, target)));
  return [...workspacePackageAliases(), ...serverAliases];
}
