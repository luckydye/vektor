import type { BlobStore } from "#files/storage.ts";
import { ensureCache } from "./cache.ts";
import { MAX_LFS_POINTER_BYTES, parseLfsPointer, readLfsObject } from "./lfs.ts";
import { git, gitBytes } from "./run.ts";

const UNIT = "\x1f";

export interface TreeEntry {
  name: string;
  path: string;
  type: "blob" | "tree";
  size: number | null;
}

export interface Commit {
  oid: string;
  shortOid: string;
  subject: string;
  author: string;
  authoredAt: string;
  parents: string[];
}

export interface RepositoryOverview {
  empty: boolean;
  branch: string;
  branches: string[];
  head: Commit | null;
}

export function isSafeRev(rev: string): boolean {
  return /^[A-Za-z0-9][\w./-]{0,254}$/.test(rev) && !rev.includes("..");
}

export function isSafePath(path: string): boolean {
  if (path === "") return true;
  if (path.length > 1024) return false;
  if (path.startsWith("/") || path.startsWith("-") || path.includes("..")) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: a path carrying one is not a path
  return !/[\x00-\x1f]/.test(path);
}

async function repoDir(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
): Promise<string | null> {
  const cache = await ensureCache(storage, spaceId, documentId, defaultBranch);
  return cache?.dir ?? null;
}

export async function log(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
  rev: string,
  limit: number,
): Promise<Commit[]> {
  const dir = await repoDir(storage, spaceId, documentId, defaultBranch);
  if (!dir) return [];

  const output = await git(dir, [
    "log",
    `--max-count=${limit}`,
    `--format=%H${UNIT}%h${UNIT}%s${UNIT}%an${UNIT}%aI${UNIT}%P`,
    rev,
    "--",
  ]).catch(() => null);
  if (output === null) return [];

  const commits: Commit[] = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [oid, shortOid, subject, author, authoredAt, parents] = line.split(UNIT);
    commits.push({
      oid,
      shortOid,
      subject,
      author,
      authoredAt,
      parents: parents ? parents.split(" ").filter(Boolean) : [],
    });
  }
  return commits;
}

export async function overview(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
): Promise<RepositoryOverview | null> {
  const cache = await ensureCache(storage, spaceId, documentId, defaultBranch);
  if (!cache) return null;

  const branches = Object.keys(cache.loaded.state.refs)
    .filter((name) => name.startsWith("refs/heads/"))
    .map((name) => name.slice("refs/heads/".length))
    .sort();

  if (branches.length === 0) {
    return { empty: true, branch: defaultBranch, branches: [], head: null };
  }

  const branch = branches.includes(defaultBranch) ? defaultBranch : branches[0];
  const [head] = await log(storage, spaceId, documentId, defaultBranch, branch, 1);
  return { empty: false, branch, branches, head: head ?? null };
}

export async function tree(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
  rev: string,
  path: string,
): Promise<TreeEntry[] | null> {
  const dir = await repoDir(storage, spaceId, documentId, defaultBranch);
  if (!dir) return null;

  const output = await git(dir, [
    "ls-tree",
    `--format=%(objecttype)${UNIT}%(objectsize)${UNIT}%(path)`,
    rev,
    "--",
    ...(path === "" ? [] : [`${path.replace(/\/$/, "")}/`]),
  ]).catch(() => null);
  if (output === null) return null;

  const entries: TreeEntry[] = [];
  for (const line of output.split("\n")) {
    if (!line) continue;
    const [type, size, entryPath] = line.split(UNIT);
    if (type !== "blob" && type !== "tree") continue;
    entries.push({
      name: entryPath.split("/").pop() ?? entryPath,
      path: entryPath,
      type,
      size: type === "blob" ? Number(size) : null,
    });
  }
  return entries.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "tree" ? -1 : 1,
  );
}

export interface Blob {
  text: string | null;
  size: number;
  lfs?: { oid: string; available: boolean };
}

const MAX_BLOB_BYTES = 1024 * 1024;

export async function blob(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
  rev: string,
  path: string,
): Promise<Blob | null> {
  const dir = await repoDir(storage, spaceId, documentId, defaultBranch);
  if (!dir) return null;

  const reported = await git(dir, ["cat-file", "-s", `${rev}:${path}`]).catch(() => null);
  if (reported === null) return null;
  const size = Number(reported.trim());
  if (!Number.isFinite(size)) return null;
  if (size > MAX_BLOB_BYTES) return { text: null, size };

  const content = await git(dir, ["cat-file", "blob", `${rev}:${path}`]).catch(
    () => null,
  );
  if (content === null) return null;
  const pointer = size <= MAX_LFS_POINTER_BYTES ? parseLfsPointer(content) : null;
  if (pointer) {
    const stored = await readLfsObject(storage, spaceId, documentId, pointer.oid);
    void stored?.body.cancel();
    return {
      text: null,
      size: pointer.size,
      lfs: { oid: pointer.oid, available: stored !== null },
    };
  }
  return { text: content.includes("\0") ? null : content, size };
}

export async function raw(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
  rev: string,
  path: string,
): Promise<{ body: Buffer | ReadableStream<Uint8Array>; size: number } | null> {
  const dir = await repoDir(storage, spaceId, documentId, defaultBranch);
  if (!dir) return null;
  const bytes = await gitBytes(dir, ["cat-file", "blob", `${rev}:${path}`]);
  if (!bytes) return null;
  const pointer =
    bytes.byteLength <= MAX_LFS_POINTER_BYTES
      ? parseLfsPointer(bytes.toString("utf8"))
      : null;
  if (!pointer) return { body: bytes, size: bytes.byteLength };
  return readLfsObject(storage, spaceId, documentId, pointer.oid);
}

export async function resolveCommit(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  defaultBranch: string,
  rev: string,
): Promise<string | null> {
  const dir = await repoDir(storage, spaceId, documentId, defaultBranch);
  if (!dir) return null;
  const output = await git(dir, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${rev}^{commit}`,
  ]).catch(() => null);
  return output?.trim() || null;
}
