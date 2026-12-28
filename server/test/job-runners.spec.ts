import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpHttpClient, acpUpdateReader } from "@vektorapp/agent/acp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readWorkflowRunLogLines } from "#utils/workflowRunLogs.ts";
import { createZipBuffer } from "#utils/zip.ts";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7599;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

type JobRequest = {
  kind: string;
  prelude: string;
  script: string;
  inputs: Record<string, unknown>;
  host: { url: string; token: string };
};

type OllamaRequest = {
  messages: Array<{ role: string; content: string }>;
  tools?: unknown[];
};

const REPORT = "subagent (event): ";

/** Hands each message's text to a subagent on a node, and passes on what it reports. */
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const { messages, tools } = (await request.json()) as OllamaRequest;
    const last = messages.at(-1);
    const posted = messages.findLast(
      ({ role, content }) => role === "user" && !content.startsWith("Context for this"),
    );
    const line = posted?.content.split("\n")[0] ?? "";
    const args = { title: "Do it", task: line.split(": ").at(-1), onRunner: true };
    const message = !tools?.length
      ? { content: "ok" }
      : last?.role === "tool"
        ? { content: "Started." }
        : line.startsWith(REPORT)
          ? { content: `It said: ${line.slice(REPORT.length)}` }
          : {
              content: "",
              tool_calls: [{ function: { name: "start_subagent", arguments: args } }],
            };
    return new Response(
      `${JSON.stringify({ message: { role: "assistant", ...message }, done: true })}\n`,
      { headers: { "Content-Type": "application/x-ndjson" } },
    );
  },
});

let server: TestServerProcess;
let node: TestServerProcess;
let runner: ReturnType<typeof Bun.serve>;
let spaceId: string;
let secret: string;
const received: JobRequest[] = [];
const nodeHome = mkdtempSync(join(tmpdir(), "vektor-node-"));

async function apiJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await apiRequest(path, options);
  if (!response.ok) {
    throw new Error(`${path} → ${response.status}: ${await response.text()}`);
  }
  return (await response.json()) as T;
}

const post = <T>(path: string, body: unknown) =>
  apiJson<T>(path, { method: "POST", body: JSON.stringify(body) });

type Outputs = Record<string, { url?: string; size?: number } | string>;

const runJob = (jobId: string, target: string, inputs = {}) =>
  post<{ outputs: Outputs; logs: string[] }>(`/api/v1/spaces/${spaceId}/jobs/run`, {
    jobId,
    inputs,
    node: target,
  });

async function startWorkflow(content: string, target: string): Promise<string> {
  const { document } = await post<{ document: { id: string } }>(
    `/api/v1/spaces/${spaceId}/documents`,
    { type: "workflow", content, properties: { title: "runner test" } },
  );
  const { runId } = await post<{ runId: string }>(
    `/api/v1/spaces/${spaceId}/workflows/runs`,
    { documentId: document.id, inputs: { n: 3 }, node: target },
  );
  return runId;
}

async function settled(runId: string) {
  const run = await apiJson<{
    runId: string;
    createdAt: string;
    status: string;
    error: string | null;
    resultArtifact: { url: string } | null;
  }>(`/api/v1/spaces/${spaceId}/workflows/runs/${runId}?wait=30`);
  return { ...run, logs: await readWorkflowRunLogLines(apiJson, spaceId, run) };
}

const EXTENSION = createZipBuffer([
  {
    name: "manifest.json",
    data: Buffer.from(
      JSON.stringify({
        id: "runner-ext",
        name: "Runner Test",
        version: "1.0.0",
        entries: {},
        jobs: [
          { id: "make", name: "Make", entry: "jobs/make.js" },
          { id: "tools", name: "Tools", entry: "jobs/tools.js" },
        ],
      }),
    ),
  },
  {
    name: "jobs/make.js",
    data: Buffer.from(`
      log("making", input.n);
      const digest = await hash("sha256", "abc");
      await output({
        double: { type: "text", value: String(input.n * 2) },
        digest,
        file: { type: "blob", bytes: new TextEncoder().encode("made"), mimeType: "text/plain" },
      });
    `),
  },
  {
    name: "jobs/tools.js",
    data: Buffer.from(`
      await scratch.write("in.txt", "on this disk");
      await output({ text: await scratch.readText("in.txt") });
    `),
  },
]);

const WORKFLOW = `
  log("starting");
  const made = await runJob("runner-ext", "make", { n: input.n });
  return { double: made.double, file: made.file };
`;

beforeAll(async () => {
  server = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
    VEKTOR_SITE_URL: BASE_URL,
    AUTH_SECRET: "job-runners-test-secret",
    VEKTOR_AI_PROVIDER: "ollama",
    VEKTOR_AI_MODEL: "fake",
    VEKTOR_AI_BASE_URL: `http://127.0.0.1:${model.port}`,
  });
  await waitForServer(BASE_URL);

  const { space } = await post<{ space: { id: string } }>("/api/v1/spaces", {
    name: "Runner Tests",
    slug: "runner-tests",
    preferences: { workflowCreationEnabled: "true" },
  });
  spaceId = space.id;

  const form = new FormData();
  form.append("file", new File([EXTENSION], "e.zip", { type: "application/zip" }));
  const uploaded = await fetch(`${BASE_URL}/api/v1/spaces/${spaceId}/extensions`, {
    method: "POST",
    body: form,
  });
  if (!uploaded.ok) throw new Error(await uploaded.text());

  // The runner from docs/runners.md; a script saying "ignored" is accepted and never run.
  runner = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${secret}`) {
        return new Response("Unauthorized", { status: 401 });
      }
      const job = (await request.json()) as JobRequest;
      received.push(job);
      if (!job.script.includes("ignored")) {
        // biome-ignore lint/security/noGlobalEval: this is how a runner uses the prelude
        const run = (0, eval)(job.prelude);
        void run(job.host)(job.script, job.inputs);
      }
      return new Response(null, { status: 202 });
    },
  });
  ({ secret } = await post<{ secret: string }>(`/api/v1/spaces/${spaceId}/runners`, {
    name: "http-runner",
    url: `http://127.0.0.1:${runner.port}/`,
  }));

  const binary = process.env.VEKTOR_TEST_BINARY;
  node = Bun.spawn(
    [
      ...(binary ? [binary] : ["bun", "./vektor.ts"]),
      "node",
      ...["--name", "test-node"],
      ...["--cmd", "fake=bun ../packages/agent/test/fixtures/acpAgent.ts"],
    ],
    {
      env: {
        ...process.env,
        VEKTOR_HOST: BASE_URL,
        VEKTOR_SPACE_ID: spaceId,
        VEKTOR_NO_AUTH: "1",
        XDG_CONFIG_HOME: nodeHome,
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  const connected = async () => {
    const { nodes } = await apiJson<{ nodes: unknown[] }>(
      `/api/v1/spaces/${spaceId}/runners`,
    );
    return nodes.length > 0;
  };
  while (!(await connected())) await Bun.sleep(100);
}, 60_000);

afterAll(() => {
  node?.kill();
  void runner?.stop(true);
  void model.stop(true);
  server?.kill();
  rmSync(nodeHome, { recursive: true, force: true });
});

describe.each(["http-runner", "test-node"])("jobs on %s", (target) => {
  it("reports logs and outputs, and stores binary ones", async () => {
    const { outputs, logs } = await runJob("make", target, { n: 2 });
    expect(logs).toEqual(["making 2"]);
    expect(outputs.double).toEqual({ type: "text", value: "4" });
    expect(outputs.digest).toMatch(/^ba7816bf/);
    expect(outputs.file).toMatchObject({ type: "blob", size: 4 });
    const blob = await fetch(`${BASE_URL}${(outputs.file as { url: string }).url}`);
    expect(await blob.text()).toBe("made");
  });

  it("runs a workflow and its steps", async () => {
    const run = await settled(await startWorkflow(WORKFLOW, target));
    expect(run.error).toBeNull();
    expect(run.status).toBe("completed");
    expect(run.logs).toEqual(["starting", "[runner-ext/make] making 3"]);
    const result = await apiJson<Outputs>(run.resultArtifact?.url ?? "");
    expect(result.double).toBe("6");
    expect(result.file).toContain("/jobs/blobs/");
  });

  it("fails the run with the script's own message", async () => {
    const run = await settled(await startWorkflow("throw new Error('oh no');", target));
    expect(run.status).toBe("failed");
    expect(run.error).toContain("oh no");
  });
});

describe("runners", () => {
  it("gives a job on a node that node's disk, and one on an HTTP runner none", async () => {
    expect((await runJob("tools", "test-node")).outputs.text).toBe("on this disk");
    await expect(runJob("tools", "http-runner")).rejects.toThrow(
      '\\"scratchWrite\\" is not available in this job',
    );
  });

  it("stops a node's script when the run is cancelled", async () => {
    const runId = await startWorkflow("log('up'); await sleep(60000);", "test-node");
    await expect
      .poll(async () => {
        const run = await apiJson<{ status: string }>(
          `/api/v1/spaces/${spaceId}/workflows/runs/${runId}`,
        );
        return run.status;
      })
      .toBe("running");
    await apiJson(`/api/v1/spaces/${spaceId}/workflows/runs/${runId}`, {
      method: "DELETE",
    });
    expect((await settled(runId)).status).toBe("cancelled");
  });

  it("refuses calls with a wrong token, and all calls once the run is over", async () => {
    const before = received.length;
    const runId = await startWorkflow("return 'ignored';", "http-runner");
    await expect.poll(() => received.length).toBe(before + 1);
    const { host } = received[before];
    const call = async (token: string, name: string, ...args: unknown[]) => {
      const response = await fetch(host.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, args }),
      });
      return response.status;
    };
    expect(await call("guess", "touch")).toBe(401);
    expect(await call(host.token, "touch")).toBe(200);
    expect(await call(host.token, "result", { output: { by: "hand" } })).toBe(200);
    expect((await settled(runId)).status).toBe("completed");
    expect(await call(host.token, "touch")).toBe(401);
  });

  it("names the runner it could not find", async () => {
    await expect(runJob("make", "nobody")).rejects.toThrow(
      'No runner or node \\"nobody\\" is available',
    );
  });
});

describe("a bot with an ACP agent on a node", () => {
  let client: ReturnType<typeof acpHttpClient>;

  beforeAll(() => {
    client = acpHttpClient(`${BASE_URL}/api/v1/chat/acp`, {
      Origin: BASE_URL,
      "X-Space-Id": spaceId,
    });
  });

  async function ask(sessionId: string, text: string, onText = () => {}) {
    const stream = await client.stream("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    const readUpdate = acpUpdateReader();
    const events: unknown[] = [];
    const ended = await stream.read({
      onUpdate(update) {
        const event = readUpdate(update);
        events.push(event);
        if (event?.type === "text") onText();
      },
    });
    return { ended, events };
  }

  async function answered(sessionId: string, content: unknown) {
    const messages = async () =>
      (
        await apiJson<{ messages: Array<{ content: string }> }>(
          `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/messages`,
        )
      ).messages;
    await expect
      .poll(messages, { timeout: 30_000 })
      .toContainEqual(expect.objectContaining({ role: "assistant", content }));
    return messages();
  }

  it("runs subagents there, which report back and take messages", async () => {
    const { sessionId } = await client.call<{ sessionId: string }>("session/new", {
      title: "With a node",
    });
    expect(await ask(sessionId, "hello")).toEqual({
      ended: "end_turn",
      events: expect.arrayContaining([{ type: "text", text: "Started." }]),
    });
    await answered(sessionId, "It said: echo hello");

    const { sessions } = await apiJson<{ sessions: Array<{ id: string }> }>(
      `/api/v1/spaces/${spaceId}/chat/sessions?parent=${sessionId}`,
    );
    expect(sessions).toMatchObject([
      {
        title: "Do it",
        managedBy: sessionId,
        runner: expect.stringMatching(/^node:.*\/test-node$/),
        running: false,
      },
    ]);
    const threadId = sessions[0].id;
    expect(await answered(threadId, "echo hello")).toMatchObject([
      { role: "user", content: "hello", authorId: `bot:${sessionId}` },
      { role: "assistant", content: "echo hello" },
    ]);

    expect(await ask(threadId, "again")).toEqual({
      ended: "end_turn",
      events: expect.arrayContaining([{ type: "text", text: "echo again" }]),
    });
    const stopped = await ask(threadId, "wait", () => {
      void client.call("session/cancel", { sessionId: threadId });
    });
    expect(stopped.ended).toBe("cancelled");

    await ask(sessionId, "refuse");
    await answered(sessionId, expect.stringMatching(/^It said: .*refused the task/));

    // More than the two sessions the node takes; those that are done make room.
    for (const task of ["one", "two", "three"]) {
      await ask(sessionId, task);
      await answered(sessionId, `It said: echo ${task}`);
    }

    node.kill();
    const runners = `/api/v1/spaces/${spaceId}/runners`;
    await expect
      .poll(async () => (await apiJson<{ nodes: unknown[] }>(runners)).nodes)
      .toEqual([]);
    await expect(ask(threadId, "still there")).rejects.toThrow(
      '"test-node", which is offline',
    );
  });
});
