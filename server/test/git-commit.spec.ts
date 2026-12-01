/**
 * Server-side commits end to end: `commitFiles` writes history the way a bot
 * does, and a real `git` client — with git-lfs — clones what it published.
 *
 * Run with:
 *   bunx --bun vitest run --project server test/git-commit.spec.ts
 */

import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BlobStore } from "#files/storage.ts";
import { cachePath, ensureCache } from "#git/cache.ts";
import { CommitConflictError, CommitRequestError, commitFiles } from "#git/commit.ts";
import { runHttpBackend } from "#git/httpBackend.ts";
import { answerLfsBatch, getLfsObject, isLfsOid, parseLfsBatch } from "#git/lfs.ts";
import { raw } from "#git/plumbing.ts";
import { createPreviewToken, verifyPreviewToken } from "#git/preview.ts";
import type { RepositoryDocument } from "#git/repos.ts";
import { readState } from "#git/state.ts";
import { createLocalBlobStore } from "#platform/bun/localBlobStore.ts";

const SPACE = "space_commit";
const REPOSITORY: RepositoryDocument = {
  id: "doc_site",
  slug: "site",
  writable: true,
  defaultBranch: "main",
};
const AUTHOR = { name: "Site Bot", email: "noreply@vektor" };

/** A PNG header: binary by git's own test, a NUL inside the first bytes. */
const IMAGE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 1, 2, 3,
]);

let root: string;
let work: string;
let storage: BlobStore;
let server: ReturnType<typeof Bun.serve>;
let cloneUrl: string;

/** Clones and LFS downloads, read-only: the writes under test are server-side. */
async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.split("/").slice(4).join("/");

  if (path === "info/lfs/objects/batch") {
    const batch = parseLfsBatch(await request.json());
    if (!batch) return new Response("Bad batch", { status: 422 });
    return answerLfsBatch(
      storage,
      SPACE,
      REPOSITORY.id,
      batch,
      `${url.origin}${url.pathname.slice(0, -"/batch".length)}`,
      null,
    );
  }
  const oid = path.startsWith("info/lfs/objects/")
    ? path.slice("info/lfs/objects/".length)
    : "";
  if (isLfsOid(oid)) return getLfsObject(storage, SPACE, REPOSITORY.id, oid);

  const cache = await ensureCache(storage, SPACE, REPOSITORY.id, "main");
  if (!cache) return new Response("Not found", { status: 404 });
  const response = await runHttpBackend({
    dir: cache.dir,
    path,
    method: request.method,
    query: url.search.slice(1),
    headers: request.headers,
    body: request.body,
    remoteUser: "tester@example.com",
  });
  return new Response(response.body, {
    status: response.status,
    headers: response.headers,
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed:\n${stderr}`);
  return stdout;
}

/** A fresh clone, with git-lfs checking out the real bytes. */
async function clone(name: string): Promise<string> {
  await git(work, ["-c", "filter.lfs.required=true", "clone", "-q", cloneUrl, name]);
  return join(work, name);
}

const text = (content: string) => Buffer.from(content);

beforeAll(async () => {
  process.env.AUTH_SECRET ||= "test-secret-for-preview-tokens";
  root = mkdtempSync(join(tmpdir(), "vektor-commit-storage-"));
  work = mkdtempSync(join(tmpdir(), "vektor-commit-work-"));
  storage = createLocalBlobStore(root);
  await git(work, ["lfs", "install", "--skip-repo"]);
  server = Bun.serve({ port: 0, fetch: serve });
  cloneUrl = `http://127.0.0.1:${server.port}/${SPACE}/git/${REPOSITORY.slug}.git`;
});

afterAll(async () => {
  server?.stop(true);
  await rm(cachePath(SPACE, REPOSITORY.id), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe("a server-side commit", () => {
  let first: string;

  it("publishes text and binary files as one commit", async () => {
    const result = await commitFiles(storage, SPACE, REPOSITORY, {
      branch: "main",
      message: "Add the site",
      author: AUTHOR,
      files: [
        { path: "index.html", content: text("<h1>Hello</h1>\n") },
        { path: "assets/logo.png", content: IMAGE },
      ],
    });
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.parent).toBeNull();
    first = result.commit;

    const state = (await readState(storage, SPACE, REPOSITORY.id))?.state;
    expect(state?.refs["refs/heads/main"]).toBe(first);
  });

  it("clones from object storage alone, with the cache deleted", async () => {
    // Loose objects would live only in the cache; this is what proves the
    // commit reached storage as a pack.
    await rm(cachePath(SPACE, REPOSITORY.id), { recursive: true, force: true });
    const dir = await clone("cold");

    expect(await Bun.file(join(dir, "index.html")).text()).toBe("<h1>Hello</h1>\n");
    expect((await git(dir, ["rev-parse", "HEAD"])).trim()).toBe(first);
    expect((await git(dir, ["log", "-1", "--format=%an <%ae> %s"])).trim()).toBe(
      "Site Bot <noreply@vektor> Add the site",
    );
  }, 30_000);

  it("stores binary files in LFS, tracked by .gitattributes", async () => {
    const dir = join(work, "cold");
    expect(await Bun.file(join(dir, ".gitattributes")).text()).toBe(
      "*.png filter=lfs diff=lfs merge=lfs -text\n",
    );
    // The committed blob is a pointer; git-lfs checked out the real bytes.
    expect(await git(dir, ["cat-file", "blob", "HEAD:assets/logo.png"])).toMatch(
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 15\n$/,
    );
    expect(new Uint8Array(await Bun.file(join(dir, "assets/logo.png")).arrayBuffer())).toEqual(
      IMAGE,
    );
  });

  it("serves the real bytes of an LFS file to the preview", async () => {
    const content = await raw(storage, SPACE, REPOSITORY.id, "main", first, "assets/logo.png");
    expect(content).not.toBeNull();
    const body = content?.body;
    const bytes =
      body instanceof ReadableStream
        ? new Uint8Array(await new Response(body).arrayBuffer())
        : new Uint8Array(body ?? []);
    expect(bytes).toEqual(IMAGE);
  });

  it("builds on its parent, keeping and extending .gitattributes", async () => {
    const result = await commitFiles(storage, SPACE, REPOSITORY, {
      branch: "main",
      parent: first,
      message: "Second page, new photo",
      author: AUTHOR,
      files: [
        { path: "about.html", content: text("<p>About</p>\n") },
        { path: "photo.jpg", content: IMAGE },
        { path: "index.html", delete: true },
      ],
    });
    expect(result.parent).toBe(first);

    const dir = await clone("second");
    expect(await Bun.file(join(dir, "index.html")).exists()).toBe(false);
    expect(await Bun.file(join(dir, "about.html")).text()).toBe("<p>About</p>\n");
    expect(await Bun.file(join(dir, "assets/logo.png")).exists()).toBe(true);
    expect(await Bun.file(join(dir, ".gitattributes")).text()).toBe(
      "*.png filter=lfs diff=lfs merge=lfs -text\n*.jpg filter=lfs diff=lfs merge=lfs -text\n",
    );
  }, 30_000);

  it("refuses a commit built on a parent the branch has moved past", async () => {
    await expect(
      commitFiles(storage, SPACE, REPOSITORY, {
        branch: "main",
        parent: first,
        message: "Stale",
        author: AUTHOR,
        files: [{ path: "stale.txt", content: text("stale") }],
      }),
    ).rejects.toBeInstanceOf(CommitConflictError);
  });

  it("replaces the whole tree when asked", async () => {
    await commitFiles(storage, SPACE, REPOSITORY, {
      branch: "main",
      message: "Start over",
      author: AUTHOR,
      replace: true,
      files: [{ path: "index.html", content: text("<h1>New</h1>\n") }],
    });
    const dir = await clone("replaced");
    expect((await git(dir, ["ls-files"])).trim()).toBe("index.html");
  }, 30_000);

  it("rejects paths that leave the tree", async () => {
    await expect(
      commitFiles(storage, SPACE, REPOSITORY, {
        branch: "main",
        message: "Escape",
        author: AUTHOR,
        files: [{ path: "../outside", content: text("x") }],
      }),
    ).rejects.toBeInstanceOf(CommitRequestError);
  });
});

describe("a preview token", () => {
  it("grants the commit it names, and nothing once tampered with", () => {
    const grant = { spaceId: SPACE, documentId: REPOSITORY.id, commit: "a".repeat(40) };
    const token = createPreviewToken(grant);
    expect(verifyPreviewToken(token)).toEqual(grant);

    const [payload, signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify([SPACE, "doc_other", grant.commit, Date.now() + 60_000]),
    ).toString("base64url");
    expect(verifyPreviewToken(`${forged}.${signature}`)).toBeNull();
    expect(verifyPreviewToken(`${payload}.x${signature.slice(1)}`)).toBeNull();
  });
});
