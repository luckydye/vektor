import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  answerLfsBatch,
  getLfsObject,
  isLfsOid,
  parseLfsBatch,
} from "#api/routes/git/lfs.ts";
import { config } from "#config";
import { createCoreBlobStore } from "#files/coreBlobStore.ts";
import { corePlatform } from "#core/client.ts";
import { parseCoreError } from "#core/errors.ts";
import { serveGit } from "#git/http.ts";
import { bodyToStream } from "#core/streams.ts";
import type { BlobStore } from "#files/storage.ts";
import "#test/helpers/platform.ts";
import { createPreviewToken, verifyPreviewToken } from "#git/preview.ts";

const SPACE = "space_commit";
const REPOSITORY = "doc_site";
const AUTHOR = { name: "Site Bot", email: "noreply@vektor" };

const IMAGE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 1, 2, 3,
]);

let root: string;
let work: string;
let storage: BlobStore;
let server: ReturnType<typeof Bun.serve>;
let cloneUrl: string;

async function serve(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.split("/").slice(4).join("/");

  if (path === "info/lfs/objects/batch") {
    const batch = parseLfsBatch(await request.json());
    if (!batch) return new Response("Bad batch", { status: 422 });
    return answerLfsBatch(
      SPACE,
      REPOSITORY,
      batch,
      `${url.origin}${url.pathname.slice(0, -"/batch".length)}`,
      null,
    );
  }
  const oid = path.startsWith("info/lfs/objects/")
    ? path.slice("info/lfs/objects/".length)
    : "";
  if (isLfsOid(oid)) return getLfsObject(SPACE, REPOSITORY, oid);

  return serveGit(
    SPACE,
    REPOSITORY,
    request,
    path,
    url.search.slice(1),
    "tester@example.com",
  );
}

function cachePath(): string {
  const data = resolve(config().DATA_DIR?.trim() || "data");
  return join(data, "git-cache", SPACE, `${REPOSITORY}.git`);
}

async function commitErrorKind(commit: Promise<unknown>): Promise<string> {
  return commit.then(
    () => "none",
    (error: unknown) => parseCoreError(error).kind,
  );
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

async function clone(name: string): Promise<string> {
  await git(work, ["-c", "filter.lfs.required=true", "clone", "-q", cloneUrl, name]);
  return join(work, name);
}

const text = (content: string) => Buffer.from(content);

beforeAll(async () => {
  process.env.AUTH_SECRET ||= "test-secret-for-preview-tokens";
  root = mkdtempSync(join(tmpdir(), "vektor-commit-storage-"));
  work = mkdtempSync(join(tmpdir(), "vektor-commit-work-"));
  storage = createCoreBlobStore("blobs");
  await git(work, ["lfs", "install", "--skip-repo"]);
  server = Bun.serve({ port: 0, fetch: serve });
  cloneUrl = `http://127.0.0.1:${server.port}/${SPACE}/git/site.git`;
});

afterAll(async () => {
  server?.stop(true);
  await rm(cachePath(), { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe("a server-side commit", () => {
  let first: string;

  it("publishes text and binary files as one commit", async () => {
    const result = await (await corePlatform()).gitCommit(
      SPACE,
      REPOSITORY,
      {
        branch: "main",
        message: "Add the site",
        author: AUTHOR,
      },
      [
        { path: "index.html", content: text("<h1>Hello</h1>\n") },
        { path: "assets/logo.png", content: Buffer.from(IMAGE) },
      ],
    );
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(result.parent).toBeNull();
    first = result.commit;

    const state = JSON.parse(
      String(await storage.read(SPACE, `git/${REPOSITORY}/state.json`)),
    );
    expect(state.refs["refs/heads/main"]).toBe(first);
  });

  it("clones from object storage alone, with the cache deleted", async () => {
    await rm(cachePath(), { recursive: true, force: true });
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
    expect(await git(dir, ["cat-file", "blob", "HEAD:assets/logo.png"])).toMatch(
      /^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:[0-9a-f]{64}\nsize 15\n$/,
    );
    expect(new Uint8Array(await Bun.file(join(dir, "assets/logo.png")).arrayBuffer())).toEqual(
      IMAGE,
    );
  });

  it("serves the real bytes of an LFS file to the preview", async () => {
    const core = await corePlatform();
    const content = await core.gitRaw(SPACE, REPOSITORY, first, "assets/logo.png");
    if (!content) throw new Error("The logo is missing");
    const bytes = new Uint8Array(await new Response(bodyToStream(content)).arrayBuffer());
    expect(bytes).toEqual(IMAGE);
  });

  it("builds on its parent, keeping and extending .gitattributes", async () => {
    const result = await (await corePlatform()).gitCommit(
      SPACE,
      REPOSITORY,
      {
        branch: "main",
        parent: first,
        message: "Second page, new photo",
        author: AUTHOR,
      },
      [
        { path: "about.html", content: text("<p>About</p>\n") },
        { path: "photo.jpg", content: Buffer.from(IMAGE) },
        { path: "index.html" },
      ],
    );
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
    const refused = (await corePlatform()).gitCommit(
      SPACE,
      REPOSITORY,
      {
        branch: "main",
        parent: first,
        message: "Stale",
        author: AUTHOR,
      },
      [{ path: "stale.txt", content: text("stale") }],
    );
    expect(await commitErrorKind(refused)).toBe("conflict");
  });

  it("replaces the whole tree when asked", async () => {
    await (await corePlatform()).gitCommit(
      SPACE,
      REPOSITORY,
      {
        branch: "main",
        message: "Start over",
        author: AUTHOR,
        replace: true,
      },
      [{ path: "index.html", content: text("<h1>New</h1>\n") }],
    );
    const dir = await clone("replaced");
    expect((await git(dir, ["ls-files"])).trim()).toBe("index.html");
  }, 30_000);

  it("rejects paths that leave the tree", async () => {
    const refused = (await corePlatform()).gitCommit(
      SPACE,
      REPOSITORY,
      {
        branch: "main",
        message: "Escape",
        author: AUTHOR,
      },
      [{ path: "../outside", content: text("x") }],
    );
    expect(await commitErrorKind(refused)).toBe("invalid");
  });
});

describe("a preview token", () => {
  it("grants the commit it names, and nothing once tampered with", () => {
    const grant = { spaceId: SPACE, documentId: REPOSITORY, commit: "a".repeat(40) };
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
