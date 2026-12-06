import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "#config";
import type { BlobStore } from "#files/storage.ts";
import { appLogger } from "#observability/logger.ts";
import { git } from "./run.ts";
import { ensureState, type LoadedState, packPath } from "./state.ts";

const MARKER = ".vektor-state";

export function cacheRoot(): string {
  return join(resolve(config().DATA_DIR?.trim() || "data"), "git-cache");
}

export function cachePath(spaceId: string, documentId: string): string {
  return join(cacheRoot(), spaceId, `${documentId}.git`);
}

const locks = new Map<string, Promise<unknown>>();

export function withRepoLock<T>(
  spaceId: string,
  documentId: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = `${spaceId}/${documentId}`;
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(work, work);
  locks.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next as Promise<T>;
}

async function initBare(dir: string, defaultBranch: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(dir, ["init", "--quiet", "--bare", `--initial-branch=${defaultBranch}`]);
  await git(dir, ["config", "receive.unpackLimit", "0"]);
  await git(dir, ["config", "pack.writeReverseIndex", "false"]);
  await git(dir, ["config", "gc.auto", "0"]);
}

export async function localPackNames(dir: string): Promise<string[]> {
  const entries = await readdir(join(dir, "objects", "pack")).catch(() => [] as string[]);
  return entries
    .filter((entry) => entry.endsWith(".pack"))
    .map((entry) => entry.slice(0, -".pack".length));
}

async function downloadPack(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  dir: string,
  name: string,
): Promise<void> {
  for (const extension of ["pack", "idx"]) {
    const body = await storage.read(spaceId, packPath(documentId, name, extension));
    if (!body) throw new Error(`Missing ${name}.${extension} for ${documentId}`);
    await writeFile(join(dir, "objects", "pack", `${name}.${extension}`), body);
  }
}

async function writeRefs(dir: string, loaded: LoadedState): Promise<void> {
  const lines = Object.entries(loaded.state.refs).map(([name, oid]) => `${oid} ${name}`);
  await writeFile(
    join(dir, "packed-refs"),
    `${["# pack-refs with: peeled", ...lines].join("\n")}\n`,
  );
  await rm(join(dir, "refs", "heads"), { recursive: true, force: true });
  await rm(join(dir, "refs", "tags"), { recursive: true, force: true });
  await mkdir(join(dir, "refs", "heads"), { recursive: true });
  await writeFile(join(dir, "HEAD"), `ref: refs/heads/${loaded.state.defaultBranch}\n`);
}

export async function ensureCache(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
): Promise<{ dir: string; loaded: LoadedState } | null> {
  const loaded = await ensureState(storage, spaceId, documentId, defaultBranch);
  if (!loaded) return null;

  const dir = cachePath(spaceId, documentId);
  const marker = await readFile(join(dir, MARKER), "utf8").catch(() => null);
  if (marker === loaded.etag) return { dir, loaded };

  if (marker === null) {
    await rm(dir, { recursive: true, force: true });
    await initBare(dir, loaded.state.defaultBranch);
  }

  const present = new Set(await localPackNames(dir));
  for (const name of loaded.state.packs) {
    if (present.has(name)) continue;
    await downloadPack(storage, spaceId, documentId, dir, name);
  }

  await writeRefs(dir, loaded);
  await writeFile(join(dir, MARKER), loaded.etag);
  return { dir, loaded };
}

export async function markCache(dir: string, etag: string): Promise<void> {
  await writeFile(join(dir, MARKER), etag);
}

export async function invalidateCache(
  spaceId: string,
  documentId: string,
): Promise<void> {
  await rm(cachePath(spaceId, documentId), { recursive: true, force: true }).catch(
    (error) => {
      appLogger.warn("Failed to drop git cache", {
        spaceId,
        documentId,
        error: String(error),
      });
    },
  );
}
