import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";


const APP_ROOT = resolve(import.meta.dirname, "..");

const DB_ROOTS = [
  "src/db",
  "src/acl",
  "src/jobs",
  "src/api",
  "src/notifications",
  "src/observability",
];

const CHOKE_POINT = "src/db/client/query.ts";

const FORBIDDEN = [
  { pattern: /\.get\(\)/g, use: "one()" },
  { pattern: /\.all\(\)/g, use: "many()" },
  { pattern: /\.run\(\s*(sql|\))/g, use: "exec()" },
  { pattern: /\.(get|all)\(\s*sql/g, use: "many(db, statement)" },
];

function typescriptFilesIn(directory: string): string[] {
  const absolute = join(APP_ROOT, directory);
  const found: string[] = [];

  for (const entry of readdirSync(absolute)) {
    const path = join(absolute, entry);
    if (statSync(path).isDirectory()) {
      found.push(...typescriptFilesIn(join(directory, entry)));
    } else if (entry.endsWith(".ts")) {
      found.push(relative(APP_ROOT, path));
    }
  }

  return found;
}

describe("database result shapes", () => {
  const files = DB_ROOTS.flatMap(typescriptFilesIn).filter(
    (file) => file !== CHOKE_POINT,
  );

  it("covers the server's database code", () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it.each(FORBIDDEN)("routes $use instead of $pattern", ({ pattern, use }) => {
    const offenders = files.filter((file) => {
      const source = readFileSync(join(APP_ROOT, file), "utf8");
      pattern.lastIndex = 0;
      return pattern.test(source);
    });

    expect(offenders, `use ${use} from #db/client/query.ts`).toStrictEqual([]);
  });
});
