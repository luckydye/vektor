import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRouteDoc } from "./comments.ts";
import type { RouteDoc } from "./types.ts";

const ROUTES_FILES = [
  fileURLToPath(new URL("../../../src/api/routes.ts", import.meta.url)),
  fileURLToPath(new URL("../../../src/api/gitRoutes.ts", import.meta.url)),
];

const IMPORT_PATTERN = /import \* as (\w+) from "(\.\/routes\/[^"]+)";/g;
const ENTRY_PATTERN = /pattern:\s*"([^"]+)"[\s\S]*?module:\s*(\w+)/g;

async function patternFilePaths(): Promise<Map<string, string>> {
  const patternToPath = new Map<string, string>();
  for (const routesFile of ROUTES_FILES) {
    const source = await readFile(routesFile, "utf8");

    const localNameToPath = new Map<string, string>();
    for (const [, localName, importPath] of source.matchAll(IMPORT_PATTERN)) {
      localNameToPath.set(localName, join(dirname(routesFile), importPath));
    }

    for (const [, pattern, localName] of source.matchAll(ENTRY_PATTERN)) {
      const path = localNameToPath.get(localName);
      if (path) patternToPath.set(pattern, path);
    }
  }
  return patternToPath;
}

export async function loadRouteDocs(): Promise<Record<string, RouteDoc>> {
  const patternToPath = await patternFilePaths();
  const routeDocs: Record<string, RouteDoc> = {};

  for (const [pattern, path] of patternToPath) {
    const source = await readFile(path, "utf8");
    let doc: RouteDoc | undefined;
    try {
      doc = parseRouteDoc(source);
    } catch (error) {
      throw new Error(
        `Failed to parse OpenAPI doc comments in ${path} (${pattern}): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (doc) routeDocs[pattern] = doc;
  }

  return routeDocs;
}
