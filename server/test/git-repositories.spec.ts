import { mkdtempSync, rmSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isGitPath } from "#api/server/router.ts";
import { config } from "#config";
import { createCoreBlobStore } from "#files/coreBlobStore.ts";
import { receiveGit, serveGit } from "#git/http.ts";
import type { BlobStore } from "#files/storage.ts";
import "#test/helpers/platform.ts";
import {
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const SPACE = "space_git";
const DOC = "doc_piano";

let root: string;
let work: string;
let storage: BlobStore;
let server: ReturnType<typeof Bun.serve>;
let origin: string;

function cachePath(documentId: string): string {
  const data = resolve(config().DATA_DIR?.trim() || "data");
  return join(data, "git-cache", SPACE, `${documentId}.git`);
}

async function readState(documentId: string): Promise<{
  refs: Record<string, string>;
  packs: string[];
  log: { refUpdates: unknown[] }[];
} | null> {
  const body = await storage.read(SPACE, `git/${documentId}/state.json`);
  return body && JSON.parse(body.toString());
}

async function serveRepo(documentId: string, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.split("/").slice(4).join("/");
  const query = url.search.slice(1);
  const user = "tester@example.com";
  if (path !== "git-receive-pack") {
    return serveGit(SPACE, documentId, request, path, query, user);
  }
  const received = await receiveGit(SPACE, documentId, request, path, query, user);
  return received ?? new Response("Conflict", { status: 409 });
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

async function commit(dir: string, file: string, body: string): Promise<void> {
  await Bun.write(join(dir, file), body);
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", `add ${file}`]);
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "vektor-git-storage-"));
  work = mkdtempSync(join(tmpdir(), "vektor-git-work-"));
  storage = createCoreBlobStore("blobs");

  server = Bun.serve({ port: 0, fetch: (request) => serveRepo(DOC, request) });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  rmSync(root, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe("an empty repository", () => {
  it("clones, with HEAD pointing at the branch it was created for", async () => {
    const empty = Bun.serve({
      port: 0,
      fetch: (request) => serveRepo("hollow", request),
    });
    try {
      await git(work, [
        "clone",
        "-q",
        `http://127.0.0.1:${empty.port}/${SPACE}/git/hollow.git`,
        "hollow",
      ]);
      const head = await git(join(work, "hollow"), ["symbolic-ref", "HEAD"]);
      expect(head.trim()).toBe("refs/heads/main");
    } finally {
      empty.stop(true);
    }
  }, 30_000);
});

describe("push and clone", () => {
  it("accepts a push over smart HTTP", async () => {
    const dir = join(work, "author");
    await git(work, ["init", "-q", "-b", "main", "author"]);
    await git(dir, ["config", "user.email", "tester@example.com"]);
    await git(dir, ["config", "user.name", "Tester"]);
    await git(dir, ["config", "commit.gpgsign", "false"]);
    await commit(dir, "README.md", "# piano\n");
    await git(dir, ["remote", "add", "origin", `${origin}/${SPACE}/git/${DOC}.git`]);
    await git(dir, ["push", "-q", "origin", "main"]);

    const state = await readState(DOC);
    expect(state?.refs["refs/heads/main"]).toMatch(/^[0-9a-f]{40}$/);
    expect(state?.packs).toHaveLength(1);
    expect(state?.log.at(-1)?.refUpdates).toEqual([
      { name: "refs/heads/main", from: null, to: state?.refs["refs/heads/main"] },
    ]);
  });

  it("serves a clone of what was pushed", async () => {
    await git(work, ["clone", "-q", `${origin}/${SPACE}/git/${DOC}.git`, "reader"]);
    expect(await Bun.file(join(work, "reader", "README.md")).text()).toBe("# piano\n");
  });

  it("clones from object storage alone, with the cache deleted", async () => {
    await rm(cachePath(DOC), { recursive: true, force: true });

    await git(work, ["clone", "-q", `${origin}/${SPACE}/git/${DOC}.git`, "cold"]);
    expect(await Bun.file(join(work, "cold", "README.md")).text()).toBe("# piano\n");

    const authored = await git(join(work, "author"), ["rev-parse", "HEAD"]);
    const cloned = await git(join(work, "cold"), ["rev-parse", "HEAD"]);
    expect(cloned).toBe(authored);
  });

  it("carries a second push through to a cold clone", async () => {
    const dir = join(work, "author");
    await commit(dir, "SONG.md", "chorus\n");
    await git(dir, ["push", "-q", "origin", "main"]);

    await rm(cachePath(DOC), { recursive: true, force: true });
    await git(work, ["clone", "-q", `${origin}/${SPACE}/git/${DOC}.git`, "cold2"]);
    expect(await Bun.file(join(work, "cold2", "SONG.md")).text()).toBe("chorus\n");
  });

  it("keeps every pushed pack in storage", async () => {
    const state = await readState(DOC);
    const { files } = await storage.list(SPACE, { prefix: `git/${DOC}/pack/` });
    for (const name of state?.packs ?? []) {
      expect(files.some((file) => file.key.endsWith(`${name}.pack`))).toBe(true);
      expect(files.some((file) => file.key.endsWith(`${name}.idx`))).toBe(true);
    }
  });

  it("writes no loose objects, only packs", async () => {
    const objects = join(cachePath(DOC), "objects");
    const entries = await readdir(objects);
    expect(entries.filter((entry) => /^[0-9a-f]{2}$/.test(entry))).toEqual([]);
  });
});

describe("a stale push", () => {
  it("rejects a second push built on a ref that has moved", async () => {
    const dir = join(work, "author");
    await git(work, ["clone", "-q", `${origin}/${SPACE}/git/${DOC}.git`, "stale"]);
    const stale = join(work, "stale");
    await git(stale, ["config", "user.email", "other@example.com"]);
    await git(stale, ["config", "user.name", "Other"]);
    await git(stale, ["config", "commit.gpgsign", "false"]);

    await commit(dir, "FIRST.md", "first\n");
    await git(dir, ["push", "-q", "origin", "main"]);
    await commit(stale, "SECOND.md", "second\n");

    await expect(git(stale, ["push", "origin", "main"])).rejects.toThrow();
    expect(await Bun.file(join(work, "author", "FIRST.md")).text()).toBe("first\n");
  });
});

describe("repack", () => {
  it("consolidates once the pack count passes the threshold", async () => {
    const dir = join(work, "author");
    for (let i = 0; i < 14; i++) {
      await commit(dir, `track-${i}.md`, `track ${i}\n`);
      await git(dir, ["push", "-q", "origin", "main"]);
    }

    const state = await readState(DOC);
    expect(state?.packs.length).toBeLessThanOrEqual(12);

    await rm(cachePath(DOC), { recursive: true, force: true });
    await git(work, ["clone", "-q", `${origin}/${SPACE}/git/${DOC}.git`, "packed"]);
    expect(await Bun.file(join(work, "packed", "track-13.md")).text()).toBe("track 13\n");
  }, 60_000);
});

describe("the routing gate", () => {
  it.each([
    ["/personal/git/piano.git/info/refs", true],
    ["/personal/git/piano/git-upload-pack", true],
    ["/personal/git/", true],
    ["/personal/git", false],
    ["/personal/gitlab/x", false],
    ["/personal/doc/git/notes", false],
    ["/git/personal/piano.git", false],
    ["//git/x", false],
    ["/", false],
    ["", false],
  ])("%s -> %s", (pathname, expected) => {
    expect(isGitPath(pathname)).toBe(expected);
  });
});

describe("the clone URL", () => {
  const PORT = 7541;
  const appUrl = testBaseUrl(PORT);
  let serverProcess: TestServerProcess;

  beforeAll(async () => {
    serverProcess = startTestServer(PORT, { VEKTOR_NO_AUTH: "1" });
    await waitForServer(appUrl);
  }, 60_000);

  afterAll(() => {
    serverProcess?.kill();
  });

  it("is served by the git route, not the frontend", async () => {
    const response = await fetch(
      `${appUrl}/no-such-space/git/piano.git/info/refs?service=git-upload-pack`,
    );
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("text/plain");
    expect(await response.text()).toBe("Not found\n");
  });

  it("leaves ordinary space paths alone", async () => {
    const response = await fetch(`${appUrl}/no-such-space/somewhere`);
    expect(await response.text()).not.toBe("Not found\n");
  });

  it("accepts a clone URL without the conventional .git suffix", async () => {
    const response = await fetch(
      `${appUrl}/no-such-space/git/piano/info/refs?service=git-upload-pack`,
    );
    expect(await response.text()).toBe("Not found\n");
  });
});
