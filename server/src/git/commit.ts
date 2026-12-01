/**
 * Writing history from the server: a commit made of files handed over in a
 * request, for callers that have no git of their own — the in-app agent above
 * all, whose filesystem lives in memory.
 *
 * One `git fast-import` per commit: it takes the whole commit on stdin and
 * writes a single packfile, which is the only shape `publishPush` publishes.
 * Binary files go to LFS, as git-lfs would put them. From there the commit is
 * indistinguishable from a push.
 */

import type { BlobStore } from "#files/storage.ts";
import { ensureCache, invalidateCache, withRepoLock } from "./cache.ts";
import { lfsPointerText, storeLfsObject } from "./lfs.ts";
import { isSafePath, isSafeRev } from "./plumbing.ts";
import { publishPush, readRefs } from "./publish.ts";
import type { RepositoryDocument } from "./repos.ts";
import { git } from "./run.ts";

export type CommitFile =
  | { path: string; content: Uint8Array }
  | { path: string; delete: true };

export interface CommitRequest {
  branch: string;
  /** The commit the caller built on; refused when the branch has moved past it. */
  parent?: string;
  message: string;
  author: { name: string; email: string };
  /** Start from an empty tree instead of the parent's, so `files` is the whole tree. */
  replace?: boolean;
  files: CommitFile[];
}

export interface CommitResult {
  commit: string;
  branch: string;
  /** The commit it was built on; null for the first commit on the branch. */
  parent: string | null;
}

/** The branch moved since the caller read it, or another writer won the publish. */
export class CommitConflictError extends Error {}

/** A commit request that could never be written, whatever the repository holds. */
export class CommitRequestError extends Error {}

/** A name or email git would read as part of the identity line's syntax. */
function assertIdentityPart(value: string, label: string): void {
  if (!value || /[<>\n\r\0]/.test(value))
    throw new CommitRequestError(`Invalid author ${label}`);
}

/** The fast-import stream for one commit. */
function importStream(
  ref: string,
  parent: string | null,
  request: CommitRequest,
): Uint8Array {
  const chunks: Buffer[] = [];
  const line = (text: string) => chunks.push(Buffer.from(`${text}\n`));
  const data = (bytes: Uint8Array) => {
    line(`data ${bytes.byteLength}`);
    chunks.push(Buffer.from(bytes));
    line("");
  };

  const { name, email } = request.author;
  line(`commit ${ref}`);
  line(`committer ${name} <${email}> ${Math.floor(Date.now() / 1000)} +0000`);
  data(Buffer.from(request.message));
  if (parent) line(`from ${parent}`);
  if (request.replace) line("deleteall");
  for (const file of request.files) {
    if ("delete" in file) {
      line(`D ${file.path}`);
      continue;
    }
    line(`M 100644 inline ${file.path}`);
    data(file.content);
  }
  line("");
  return Buffer.concat(chunks);
}

const ATTRIBUTES = ".gitattributes";

/** How much of a file git looks through for a NUL byte when deciding it is binary. */
const BINARY_SNIFF_BYTES = 8000;

function isBinary(content: Uint8Array): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

/**
 * The `.gitattributes` pattern tracking `path` in LFS: its extension, as
 * `git lfs track` writes it, else the path itself with whitespace escaped.
 */
function lfsAttributeLine(path: string): string {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  const pattern =
    dot > 0 ? `*.${name.slice(dot + 1)}` : path.replace(/\s/g, "[[:space:]]");
  return `${pattern} filter=lfs diff=lfs merge=lfs -text`;
}

/** The `.gitattributes` this commit would leave in place, before LFS adds to it. */
async function currentAttributes(
  dir: string,
  parent: string | null,
  request: CommitRequest,
): Promise<string> {
  const given = request.files.find((file) => file.path === ATTRIBUTES);
  if (given) return "delete" in given ? "" : Buffer.from(given.content).toString("utf8");
  if (!parent || request.replace) return "";
  const listed = await git(dir, ["ls-tree", "--name-only", parent, "--", ATTRIBUTES]);
  return listed.trim()
    ? await git(dir, ["cat-file", "blob", `${parent}:${ATTRIBUTES}`])
    : "";
}

/**
 * The files with every binary one stored in LFS and committed as its pointer,
 * plus `.gitattributes` tracking them — so a clone with git-lfs checks out the
 * real bytes, exactly as if the files had been pushed by git-lfs itself.
 *
 * Objects are stored before any commit names them, the same order a push
 * keeps.
 */
async function moveBinariesToLfs(
  storage: BlobStore,
  spaceId: string,
  documentId: string,
  dir: string,
  parent: string | null,
  request: CommitRequest,
): Promise<CommitFile[]> {
  const lines = new Set<string>();
  const files: CommitFile[] = [];
  for (const file of request.files) {
    if ("delete" in file || file.path === ATTRIBUTES || !isBinary(file.content)) {
      files.push(file);
      continue;
    }
    const pointer = await storeLfsObject(storage, spaceId, documentId, file.content);
    files.push({ path: file.path, content: Buffer.from(lfsPointerText(pointer)) });
    lines.add(lfsAttributeLine(file.path));
  }
  if (lines.size === 0) return files;

  const current = await currentAttributes(dir, parent, request);
  const existing = new Set(current.split("\n").map((line) => line.trim()));
  const missing = [...lines].filter((line) => !existing.has(line));
  if (missing.length === 0) return files;

  const attributes = `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`;
  return [
    ...files.filter((file) => file.path !== ATTRIBUTES),
    { path: ATTRIBUTES, content: Buffer.from(attributes) },
  ];
}

/**
 * Commit `request.files` onto `request.branch` and publish it.
 *
 * Runs under the repository lock, so it serialises with pushes on this
 * process; a writer on another process is caught by `publishPush`'s
 * compare-and-swap, which surfaces here as a conflict.
 */
export async function commitFiles(
  storage: BlobStore,
  spaceId: string,
  repository: RepositoryDocument,
  request: CommitRequest,
): Promise<CommitResult> {
  if (!isSafeRev(request.branch)) throw new CommitRequestError("Invalid branch");
  if (request.parent !== undefined && !/^[0-9a-f]{40}$/.test(request.parent)) {
    throw new CommitRequestError("parent must be a full commit id");
  }
  if (!request.message.trim()) throw new CommitRequestError("A commit needs a message");
  if (request.files.length === 0 && !request.replace) {
    throw new CommitRequestError("A commit needs at least one file");
  }
  assertIdentityPart(request.author.name, "name");
  assertIdentityPart(request.author.email, "email");
  for (const file of request.files) {
    // fast-import reads a leading quote as a C-style quoted path.
    if (!file.path || !isSafePath(file.path) || file.path.startsWith('"')) {
      throw new CommitRequestError(`Invalid path: ${file.path}`);
    }
  }

  return withRepoLock(spaceId, repository.id, async () => {
    const cache = await ensureCache(
      storage,
      spaceId,
      repository.id,
      repository.defaultBranch,
    );
    if (!cache) throw new Error("Repository storage is unavailable");

    const ref = `refs/heads/${request.branch}`;
    const before = await readRefs(cache.dir);
    const parent = before[ref] ?? null;
    if (request.parent !== undefined && request.parent !== parent) {
      throw new CommitConflictError(
        `${request.branch} is at ${parent ?? "nothing"}, not ${request.parent}`,
      );
    }

    const files = await moveBinariesToLfs(
      storage,
      spaceId,
      repository.id,
      cache.dir,
      parent,
      request,
    );

    let commit: string;
    let published: boolean;
    try {
      await git(
        cache.dir,
        // Below its unpack limit fast-import writes loose objects, which
        // nothing publishes: only packs reach storage.
        ["-c", "fastimport.unpackLimit=0", "fast-import", "--quiet"],
        importStream(ref, parent, { ...request, files }),
      );
      commit = (await git(cache.dir, ["rev-parse", ref])).trim();
      ({ published } = await publishPush(
        storage,
        spaceId,
        repository.id,
        cache.dir,
        cache.loaded,
        before,
      ));
    } catch (error) {
      // The local ref may have moved without being published: the cache is
      // then the only copy of a commit nobody accepted.
      await invalidateCache(spaceId, repository.id);
      throw error;
    }
    if (!published) {
      await invalidateCache(spaceId, repository.id);
      throw new CommitConflictError(`${request.branch} was moved by another writer`);
    }
    return { commit, branch: request.branch, parent };
  });
}
