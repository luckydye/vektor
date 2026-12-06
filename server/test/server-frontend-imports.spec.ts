import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { subpathImports } from "./helpers/subpathImports.ts";


const APP_ROOT = resolve(import.meta.dirname, "..");

const FRONTEND_PACKAGES = [
  "vue",
  "@vue",
  "lit",
  "lit-html",
  "lit-element",
  "@lit",
  "@lit-labs",
  "solid-js",
  "@solidjs",
];

const EDITOR_PACKAGES = [
  "@tiptap",
  "y-prosemirror",
  "prosemirror-model",
  "prosemirror-state",
  "prosemirror-view",
  "happy-dom",
];

const SERVER_ROOTS = [
  "src/documents/schema/parse.ts",
  "src/documents/schema/render.ts",
  "src/documents/serialization.ts",
  "src/documents/serializationWorker.ts",
  "src/platform/bun/serializationPool.ts",
  "src/realtime/yjsRooms.ts",
];

const aliases: Record<string, string> = subpathImports();

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function staticImports(source: string): string[] {
  const code = stripComments(source);
  const specifiers: string[] = [];

  const fromRe =
    /(^|[\s;}])(import|export)\s+(?!type\s)([\s\S]*?)\s*from\s*["']([^"']+)["']/g;
  for (const match of code.matchAll(fromRe)) {
    const clause = match[3] ?? "";
    const bindings = clause.match(/\{([\s\S]*)\}/)?.[1];
    if (bindings?.trim()) {
      const named = bindings
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const hasDefaultOrNamespace = /^[^{]*[A-Za-z_$*]/.test(clause.split("{")[0] ?? "");
      if (!hasDefaultOrNamespace && named.every((n) => n.startsWith("type "))) continue;
    }
    specifiers.push(match[4] as string);
  }

  for (const match of code.matchAll(/(^|[\s;}])import\s+["']([^"']+)["']/g)) {
    specifiers.push(match[2] as string);
  }

  return specifiers;
}

function resolveInternal(specifier: string, fromFile: string): string | null {
  let target: string | null = null;

  if (specifier.startsWith("#")) {
    for (const [pattern, replacement] of Object.entries(aliases)) {
      if (pattern.endsWith("/*")) {
        const prefix = pattern.slice(0, -1);
        if (specifier.startsWith(prefix)) {
          target = join(
            APP_ROOT,
            replacement.slice(0, -1) + specifier.slice(prefix.length),
          );
          break;
        }
      } else if (specifier === pattern) {
        target = join(APP_ROOT, replacement);
        break;
      }
    }
  } else if (specifier.startsWith(".")) {
    target = resolve(dirname(fromFile), specifier);
  }

  if (!target) return null;
  if (/\.(css|json|svg|png|jpe?g|webp|woff2?|txt|md)(\?.*)?$/.test(target)) return null;
  return target.replace(/\?.*$/, "");
}

function readModule(path: string): string | null {
  const candidates = [
    path,
    path.replace(/\.js$/, ".ts"),
    `${path}.ts`,
    join(path, "index.ts"),
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, "utf8");
    } catch {
    }
  }
  return null;
}

function forbiddenPackage(specifier: string): string | null {
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("#") ||
    specifier.startsWith("~")
  ) {
    return null;
  }
  return (
    [...FRONTEND_PACKAGES, ...EDITOR_PACKAGES].find(
      (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
    ) ?? null
  );
}

function findViolations(root: string): string[] {
  const rootPath = join(APP_ROOT, root);
  const parents = new Map<string, string>();
  const seen = new Set<string>([rootPath]);
  const queue = [rootPath];
  const violations: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift() as string;
    const source = readModule(current);
    if (!source) continue;

    for (const specifier of staticImports(source)) {
      const pkg = forbiddenPackage(specifier);
      if (pkg) {
        const chain: string[] = [];
        for (let node: string | undefined = current; node; node = parents.get(node)) {
          chain.unshift(relative(APP_ROOT, node));
        }
        violations.push(`${chain.join("\n    → ")}\n    → imports "${specifier}"`);
        continue;
      }

      const next = resolveInternal(specifier, current);
      if (!next || seen.has(next)) continue;
      seen.add(next);
      parents.set(next, current);
      queue.push(next);
    }
  }

  return violations;
}

describe("server document path", () => {
  for (const root of SERVER_ROOTS) {
    it(`does not statically import the editor or a frontend library from ${root}`, () => {
      const violations = findViolations(root);
      expect(
        violations,
        violations.length === 0
          ? ""
          : `${root} statically reaches the editor tree or a frontend library.\n\n` +
              `Document (de)serialization goes through #documents/schema, which ` +
              `is plain data. Browser-only code belongs in a separate client ` +
              `module (see CustomBlockNodeView.ts / editSession.ts) or behind a ` +
              `dynamic import() inside the browser-only path.\n\n${violations.join("\n\n")}`,
      ).toEqual([]);
    });
  }

  it("detects an editor import when one is introduced", () => {
    expect(findViolations("src/editor/extensions.ts").length).toBeGreaterThan(0);
  });

  it("detects a frontend import when one is introduced", () => {
    expect(findViolations("src/composeables/query.ts").length).toBeGreaterThan(0);
  });
});
