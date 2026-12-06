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
  parent?: string;
  message: string;
  author: { name: string; email: string };
  replace?: boolean;
  files: CommitFile[];
}

export interface CommitResult {
  commit: string;
  branch: string;
  parent: string | null;
}

export class CommitConflictError extends Error {}

export class CommitRequestError extends Error {}

function assertIdentityPart(value: string, label: string): void {
  if (!value || /[<>\n\r\0]/.test(value))
    throw new CommitRequestError(`Invalid author ${label}`);
}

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

const BINARY_SNIFF_BYTES = 8000;

function isBinary(content: Uint8Array): boolean {
  return content.subarray(0, BINARY_SNIFF_BYTES).includes(0);
}

function lfsAttributeLine(path: string): string {
  const name = path.split("/").pop() ?? path;
  const dot = name.lastIndexOf(".");
  const pattern =
    dot > 0 ? `*.${name.slice(dot + 1)}` : path.replace(/\s/g, "[[:space:]]");
  return `${pattern} filter=lfs diff=lfs merge=lfs -text`;
}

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
