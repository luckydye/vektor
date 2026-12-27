import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { Subprocess } from "bun";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createApiRequest,
  startTestServer,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

process.env.AUTH_SECRET ??= "chat-shell-snapshot-test-secret";

const PORT = 7596;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);
const dataDir = mkdtempSync(join(tmpdir(), "vektor-shell-snapshot-"));

type OllamaMessage = { role: string; content: string };
type Row = { seq: number; role: string; content: string };

const ndjson = (lines: unknown[]) =>
  new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
    headers: { "Content-Type": "application/x-ndjson" },
  });

const bashCall = (command: string) =>
  ndjson([
    {
      message: {
        role: "assistant",
        content: "",
        tool_calls: [{ function: { name: "bash", arguments: { command } } }],
      },
      done: false,
    },
    { message: { role: "assistant", content: "" }, done: true },
  ]);

const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { messages: OllamaMessage[] };
    const lastTool = body.messages.findLastIndex((message) => message.role === "tool");
    const createPrompt = body.messages.findLastIndex((message) =>
      (message.content ?? "").includes("Create files"),
    );
    if (createPrompt > lastTool) {
      return bashCall(
        "mkdir -p /home/user/keep && printf keep > /home/user/keep/file.txt && printf drop > /tmp/drop.txt && printf discard > /dev/null",
      );
    }
    const checkPrompt = body.messages.findLastIndex((message) =>
      (message.content ?? "").includes("Check restore"),
    );
    if (checkPrompt > lastTool) {
      return bashCall(
        "cat /home/user/keep/file.txt && test ! -e /tmp/drop.txt && printf ' restored'",
      );
    }
    return ndjson([
      { message: { role: "assistant", content: "Snapshot check done" }, done: true },
    ]);
  },
});

const serverEnv = {
  VEKTOR_NO_AUTH: "1",
  VEKTOR_API_ONLY: "1",
  VEKTOR_DATA_DIR: dataDir,
  VEKTOR_AI_PROVIDER: "ollama",
  VEKTOR_AI_MODEL: "fake",
  VEKTOR_AI_BASE_URL: `http://127.0.0.1:${model.port}`,
  VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
};

let server: Subprocess;

async function startServer(): Promise<void> {
  server = startTestServer(PORT, serverEnv) as Subprocess;
  await waitForServer(BASE_URL);
}

beforeAll(() => startServer());

afterAll(() => {
  server?.kill("SIGKILL");
  model.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
});

async function acp(
  method: string,
  { spaceId, ...params }: { spaceId: string } & Record<string, unknown>,
) {
  return await apiRequest("/api/v1/chat/acp", {
    method: "POST",
    headers: { "X-Space-Id": spaceId },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

async function post(spaceId: string, sessionId: string, text: string): Promise<void> {
  const response = await acp("session/prompt", {
    spaceId,
    sessionId,
    prompt: [{ text }],
  });
  expect(response.status).toBe(200);
  await response.text();
}

async function rows(spaceId: string, sessionId: string): Promise<Row[]> {
  const response = await apiRequest(
    `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/messages`,
  );
  expect(response.status).toBe(200);
  return (await response.json()).messages as Row[];
}

const blobPath = (spaceId: string, sessionId: string) =>
  join(dataDir, "uploads", spaceId, "shell-snapshots", `${sessionId}.gz`);

const spaceDbPath = (spaceId: string) => join(dataDir, "spaces", `${spaceId}.db`);

it("stores shell snapshots in blob storage, limited to home and cwd, and restores them", async () => {
  const created = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Snapshots", slug: `snapshots-${crypto.randomUUID()}` }),
  });
  expect(created.status).toBe(201);
  const spaceId = (await created.json()).space.id as string;
  const opened = await (
    await acp("session/new", {
      spaceId,
      visibility: "space",
      title: "Scout",
    })
  ).json();
  const sessionId = opened.result.sessionId as string;

  await post(spaceId, sessionId, "Create files");
  expect((await rows(spaceId, sessionId)).at(-1)?.content).toBe("Snapshot check done");

  const snapshotFile = blobPath(spaceId, sessionId);
  expect(existsSync(snapshotFile)).toBe(true);
  const snapshot = JSON.parse(
    gunzipSync(readFileSync(snapshotFile)).toString("utf8"),
  ) as {
    entries: Array<{ path: string }>;
  };
  const paths = snapshot.entries.map((entry) => entry.path);
  expect(paths).toContain("/home/user/keep/file.txt");
  expect(paths).not.toContain("/tmp/drop.txt");
  expect(paths).not.toContain("/dev/null");

  const db = new Database(spaceDbPath(spaceId), { readonly: true });
  const columns = db.query("PRAGMA table_info(chat_session)").all() as Array<{
    name: string;
  }>;
  expect(columns.map((column) => column.name)).not.toContain("shell_snapshot");
  const migration = db.query("SELECT max(id) AS version FROM schema_migration").get() as {
    version: number;
  };
  expect(migration.version).toBeGreaterThanOrEqual(33);
  db.close();

  server.kill("SIGKILL");
  await server.exited;
  await startServer();

  await post(spaceId, sessionId, "Check restore");
  const after = await rows(spaceId, sessionId);
  const tool = after.filter((row) => row.role === "tool").at(-1);
  expect(tool?.content).toBe("keep restored");

  const deleted = await apiRequest(
    `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}`,
    { method: "DELETE" },
  );
  expect(deleted.status).toBe(200);
  expect(existsSync(snapshotFile)).toBe(false);
}, 90_000);
