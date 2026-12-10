import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Environment = {
  name: string;
  manager: string;
  id: string;
  usedAt: Date;
};

function environmentsDir(): string {
  const base = process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "vektor", "environments");
}

export function environmentName(
  manager: string,
  spaceId: string,
  environmentId: string,
): string {
  const digest = createHash("sha256")
    .update(`${manager}\0${spaceId}\0${environmentId}`)
    .digest("hex");
  return `vektor-${digest.slice(0, 16)}`;
}

export function hasEnvironment(name: string): boolean {
  return existsSync(join(environmentsDir(), name));
}

export function rememberEnvironment(name: string, manager: string, id: string): void {
  const dir = environmentsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, name), `${manager}\t${id}\n`, { mode: 0o600 });
}

export function forgetEnvironment(name: string): void {
  unlinkSync(join(environmentsDir(), name));
}

export function touchEnvironment(name: string): void {
  const now = new Date();
  try {
    utimesSync(join(environmentsDir(), name), now, now);
  } catch {
    // The marker is gone; the environment is being reaped.
  }
}

/**
 * Markers written before the file recorded its manager hold JSON and cannot be
 * stopped; they are skipped here and rewritten by the next open.
 */
export function environments(): Environment[] {
  const dir = environmentsDir();
  if (!existsSync(dir)) return [];
  const found: Environment[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const line = readFileSync(path, "utf8").split("\n")[0] ?? "";
      const [manager, id] = line.split("\t");
      if (!manager || !id) continue;
      found.push({ name, manager, id, usedAt: statSync(path).mtime });
    } catch {
      // The marker went away while we read it.
    }
  }
  return found;
}
