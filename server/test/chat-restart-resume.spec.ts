import type { Subprocess } from "bun";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createApiRequest,
  startTestServer,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

/**
 * A bot round keeps the steps it finished when it is cut short: by the server
 * being killed mid-answer, after which it resumes from them, or by a person
 * pressing stop.
 */

process.env.AUTH_SECRET ??= "chat-restart-test-secret-do-not-use-in-production";

const PORT = 7591;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

type OllamaMessage = { role: string; content: string };
type Row = { role: string; content: string; metadata: Record<string, unknown> };

/** What the fake model was asked during the current case, in order. */
let requests: OllamaMessage[][] = [];
/** Resolves once the current case's round is stuck in its third model call. */
let hung: Promise<void>;
let markHung: () => void;

beforeEach(() => {
  requests = [];
  hung = new Promise((resolve) => {
    markHung = resolve;
  });
});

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

/**
 * An Ollama stand-in: two bash steps, then a call that never answers until
 * the server dies or the round is stopped. Once told about a restart it finishes.
 */
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { messages: OllamaMessage[] };
    requests.push(body.messages);
    const text = body.messages.map((message) => message.content).join("\n");
    if (text.includes("a server restart interrupted")) {
      return ndjson([
        {
          message: { role: "assistant", content: "Finished after the restart." },
          done: true,
        },
      ]);
    }
    const results = body.messages.filter((message) => message.role === "tool").length;
    if (results === 0) return bashCall("echo step-one-done");
    if (results === 1) return bashCall("echo step-two-done");
    markHung();
    return new Response(new ReadableStream({ start() {} }));
  },
});

const serverEnv = {
  VEKTOR_NO_AUTH: "1",
  VEKTOR_API_ONLY: "1",
  VEKTOR_AI_PROVIDER: "ollama",
  VEKTOR_AI_MODEL: "fake",
  VEKTOR_AI_BASE_URL: `http://127.0.0.1:${model.port}`,
  VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
};

let server: Subprocess;

beforeAll(async () => {
  server = startTestServer(PORT, serverEnv) as Subprocess;
  await waitForServer(BASE_URL);
});

afterAll(() => {
  server?.kill("SIGKILL");
  model.stop(true);
});

async function acp(method: string, params: Record<string, unknown>) {
  return await apiRequest("/api/v1/chat/acp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

/** A fresh space and bot channel, and a post to it whose round is left running. */
async function startRound(): Promise<{ spaceId: string; sessionId: string }> {
  const created = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Rounds", slug: `rounds-${crypto.randomUUID()}` }),
  });
  expect(created.status).toBe(201);
  const spaceId = (await created.json()).space.id as string;
  const session = await acp("session/new", { spaceId, visibility: "space", title: "Scout" });
  const opened = await session.json();
  expect(opened, JSON.stringify(opened)).toHaveProperty("result.sessionId");
  const sessionId = opened.result.sessionId as string;

  // The stream is not read; the round's outcome is read from the log.
  void acp("session/prompt", {
    spaceId,
    sessionId,
    prompt: [{ type: "text", text: "Find me a workshop" }],
  }).then(
    (response) => response.text().catch(() => ""),
    () => "",
  );
  await hung;
  return { spaceId, sessionId };
}

/** The session's visible rows once `done` holds for them, or when time runs out. */
async function rowsWhen(
  spaceId: string,
  sessionId: string,
  done: (rows: Row[]) => boolean,
): Promise<Row[]> {
  let rows: Row[] = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const response = await apiRequest(
      `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/messages`,
    );
    rows = (await response.json()).messages as Row[];
    if (done(rows)) break;
    await Bun.sleep(200);
  }
  return rows;
}

describe("cut-short chat rounds", () => {
  it("resumes a round from the steps it had finished after a restart", async () => {
    const { spaceId, sessionId } = await startRound();
    // The second step is written beside the third model call.
    await Bun.sleep(1_000);
    // Written, but pending: the transcript shows the round's steps only once it ends.
    const midRound = await rowsWhen(spaceId, sessionId, () => true);
    expect(midRound.map((row) => row.content)).toEqual(["Find me a workshop"]);
    server.kill("SIGKILL");
    await server.exited;

    server = startTestServer(PORT, serverEnv) as Subprocess;
    await waitForServer(BASE_URL);

    const rows = await rowsWhen(spaceId, sessionId, (list) =>
      list.some((row) => row.content === "Finished after the restart."),
    );

    // The finished steps are back, once each, marked as interrupted work.
    const toolRows = rows.filter((row) => row.role === "tool");
    expect(toolRows.map((row) => row.content)).toEqual([
      "step-one-done",
      "step-two-done",
    ]);
    expect(toolRows.every((row) => row.metadata.interrupted === true)).toBe(true);
    expect(rows.at(-1)?.content).toBe("Finished after the restart.");
    expect(rows.some((row) => row.metadata.isError)).toBe(false);

    // The resumed round saw its earlier work and was told about the restart,
    // and no step ran twice.
    const resumedText = (requests.at(-1) ?? []).map((message) => message.content).join("\n");
    expect(resumedText).toContain("step-one-done");
    expect(resumedText).toContain("step-two-done");
    expect(resumedText).toContain("a server restart interrupted");
    expect(requests).toHaveLength(4);
  }, 90_000);

  it("keeps the finished steps of a round that is stopped", async () => {
    const { spaceId, sessionId } = await startRound();

    const cancelled = await acp("session/cancel", { spaceId, sessionId });
    expect(cancelled.status).toBe(200);

    const rows = await rowsWhen(spaceId, sessionId, (list) =>
      list.some((row) => row.content === "Response stopped."),
    );

    // Both steps stay, as ordinary rows, and the round says it was stopped.
    const toolRows = rows.filter((row) => row.role === "tool");
    expect(toolRows.map((row) => row.content)).toEqual([
      "step-one-done",
      "step-two-done",
    ]);
    expect(toolRows.some((row) => row.metadata.interrupted)).toBe(false);
    expect(rows.at(-1)).toMatchObject({
      content: "Response stopped.",
      metadata: { stopped: true },
    });
    // Stopping answers the round; nothing resumes or asks the model again.
    await Bun.sleep(500);
    expect(requests).toHaveLength(3);
  }, 60_000);
});
