import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApiRequest,
  startTestServer,
  type TestServerProcess,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

process.env.AUTH_SECRET ??= "subagent-threads-test-secret-do-not-use-in-production";

const PORT = 7600;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

type ModelMessage = { role: string; content: string };
type Row = {
  seq: number;
  role: string;
  authorId: string | null;
  content: string;
  metadata: { toolName?: string; quiet?: boolean; event?: { data?: unknown } };
};

let releaseSubagent: () => void;
const subagentReleased = new Promise<void>((resolve) => {
  releaseSubagent = resolve;
});

const reply = (message: Record<string, unknown>) =>
  new Response(
    `${JSON.stringify({ message: { role: "assistant", content: "", ...message }, done: true })}\n`,
    { headers: { "Content-Type": "application/x-ndjson" } },
  );

/** The bot hands "Write the report" to a subagent, which answers once it is released. */
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 120,
  async fetch(request) {
    const { messages } = (await request.json()) as { messages: ModelMessage[] };
    const asked = messages.findLast(
      ({ role, content }) =>
        role === "tool" || /Write the report|Second task|It is 42|Make it 43/.test(content),
    );
    if (messages[0]?.content.includes("You are a subagent of")) {
      if (asked?.content.includes("Make it 43")) return reply({ content: "Now it is 43." });
      await subagentReleased;
      return reply({ content: "It is 42." });
    }
    if (asked?.role === "tool") return reply({ content: "Started." });
    if (asked?.content.includes("Second task")) return reply({ content: "Second done." });
    if (asked?.content.includes("It is 42")) return reply({ content: "The report says 42." });
    const args = { title: "Report", task: "Write the report" };
    return reply({
      tool_calls: [{ function: { name: "start_subagent", arguments: args } }],
    });
  },
});

let server: TestServerProcess;
let spaceId: string;

beforeAll(async () => {
  server = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_IN_MEMORY_DB: "1",
    VEKTOR_API_ONLY: "1",
    VEKTOR_AI_PROVIDER: "ollama",
    VEKTOR_AI_MODEL: "fake",
    VEKTOR_AI_BASE_URL: `http://127.0.0.1:${model.port}`,
    VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
  });
  await waitForServer(BASE_URL);
  const response = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Tasks", slug: "tasks" }),
  });
  expect(response.status).toBe(201);
  spaceId = (await response.json()).space.id;
});

afterAll(() => {
  server?.kill();
  model.stop(true);
});

async function acp(method: string, params: Record<string, unknown>): Promise<Response> {
  const response = await apiRequest("/api/v1/chat/acp", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: { spaceId, ...params },
    }),
  });
  expect(response.status).toBe(200);
  return response;
}

/** Returns when the bot has answered. */
async function post(sessionId: string, text: string): Promise<void> {
  await (await acp("session/prompt", { sessionId, prompt: [{ text }] })).text();
}

async function rowsWith(sessionId: string, content: string): Promise<Row[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await apiRequest(
      `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/messages`,
    );
    const rows = (await response.json()).messages as Row[];
    if (rows.some((row) => row.content === content)) return rows;
    if (Date.now() > deadline) throw new Error(`"${content}" never arrived`);
    await Bun.sleep(100);
  }
}

describe("subagent threads", () => {
  it("work in the background, wake the chat, and take messages from people", async () => {
    const created = await acp("session/new", { visibility: "space", title: "Boss" });
    const chatId = (await created.json()).result.sessionId as string;

    await post(chatId, "Write the report");
    const started = (await rowsWith(chatId, "Started.")).find(
      (row) => row.metadata.toolName === "start_subagent",
    );
    const { threadId } = JSON.parse(started?.content ?? "") as { threadId: string };
    await post(chatId, "Second task");
    await rowsWith(chatId, "Second done.");

    const listed = await apiRequest(
      `/api/v1/spaces/${spaceId}/chat/sessions?parent=${chatId}`,
    );
    expect((await listed.json()).sessions).toMatchObject([
      {
        id: threadId,
        title: "Report",
        managedBy: chatId,
        threadRootSeq: null,
        running: true,
      },
    ]);

    releaseSubagent();
    const woken = await rowsWith(chatId, "The report says 42.");
    const report = woken.find((row) => row.content === "It is 42.");
    expect(report).toMatchObject({ role: "user", authorId: "event:subagent" });
    expect(report?.metadata.quiet).toBeUndefined();
    expect(report?.metadata.event?.data).toEqual({
      threadId,
      title: "Report",
      outcome: "finished",
    });

    await post(threadId, "Make it 43");
    await rowsWith(threadId, "Now it is 43.");
    const noted = await rowsWith(chatId, "Now it is 43.");
    expect(noted.at(-1)).toMatchObject({
      authorId: "event:subagent",
      content: "Now it is 43.",
      metadata: { quiet: true },
    });
  });
});
