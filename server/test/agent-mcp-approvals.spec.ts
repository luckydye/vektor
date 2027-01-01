import type { Subprocess } from "bun";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createZipBuffer } from "#utils/zip.ts";
import {
  createApiRequest,
  startTestServer,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

const PORT = 7593;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);
const TOOL = "mcp_tracker_close_ticket";

type McpCall = { method: string; params: { name?: string; arguments?: unknown } };

let mcpCalls: McpCall[] = [];
let toolResults: string[] = [];

beforeEach(() => {
  mcpCalls = [];
  toolResults = [];
});

const mcp = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    if (request.headers.get("authorization") !== "Bearer s3cret") {
      return new Response("Who are you?", { status: 401 });
    }
    const { id, method, params } = (await request.json()) as McpCall & { id: string };
    mcpCalls.push({ method, params });
    const results: Record<string, object> = {
      "server/discover": {
        supportedVersions: ["2026-07-28"],
        capabilities: { tools: {} },
      },
      "tools/list": {
        tools: [
          {
            name: "close_ticket",
            description: "Closes a ticket",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
          },
        ],
      },
      "tools/call": { content: [{ type: "text", text: "Ticket T-1 is closed." }] },
    };
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  },
});

/** Asks for approval, and closes the ticket only once it is given. */
function nextCall([decision, ...rest]: string[]) {
  if (decision === undefined) {
    return { name: "request_approval", arguments: { action: "Close ticket T-1" } };
  }
  if (rest.length > 0 || !decision.startsWith("Approved by")) return null;
  return { name: TOOL, arguments: { id: "T-1" } };
}

const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as {
      messages: Array<{ role: string; content: string }>;
    };
    toolResults = body.messages
      .filter((message) => message.role === "tool")
      .map((message) => message.content);
    const call = nextCall(toolResults);
    const message = call
      ? { role: "assistant", content: "", tool_calls: [{ function: call }] }
      : { role: "assistant", content: "Done." };
    return new Response(`${JSON.stringify({ message, done: true })}\n`, {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  },
});

let server: Subprocess;

beforeAll(async () => {
  server = startTestServer(PORT, {
    VEKTOR_NO_AUTH: "1",
    VEKTOR_API_ONLY: "1",
    VEKTOR_AI_PROVIDER: "ollama",
    VEKTOR_AI_MODEL: "fake",
    VEKTOR_AI_BASE_URL: `http://127.0.0.1:${model.port}`,
    VEKTOR_JOB_FETCH_ALLOW_PRIVATE: "1",
  }) as Subprocess;
  await waitForServer(BASE_URL);
});

afterAll(() => {
  server?.kill("SIGKILL");
  model.stop(true);
  mcp.stop(true);
});

async function post(path: string, body: unknown) {
  return await apiRequest(path, { method: "POST", body: JSON.stringify(body) });
}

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

async function spaceWithTracker() {
  const created = await post("/api/v1/spaces", {
    name: "Tickets",
    slug: `tickets-${crypto.randomUUID()}`,
  });
  const spaceId = (await created.json()).space.id as string;
  const space = `/api/v1/spaces/${spaceId}`;

  const secret = await post(`${space}/secrets`, {
    name: "TRACKER_TOKEN",
    value: "s3cret",
  });
  expect(secret.ok, await secret.text()).toBe(true);

  const manifest = {
    id: "tracker",
    name: "Tracker",
    version: "1.0.0",
    secrets: [{ name: "TRACKER_TOKEN", required: true }],
    agent: {
      mcpServers: [
        {
          id: "tracker",
          label: "Tracker",
          transport: "http",
          url: `http://127.0.0.1:${mcp.port}/mcp`,
          headers: { Authorization: "Bearer ${TRACKER_TOKEN}" },
        },
      ],
    },
  };
  const form = new FormData();
  const zip = createZipBuffer([
    { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
  ]);
  form.set("file", new Blob([new Uint8Array(zip)]), "tracker.zip");
  const installed = await fetch(`${BASE_URL}${space}/extensions`, {
    method: "POST",
    headers: { Origin: BASE_URL },
    body: form,
  });
  expect(installed.ok, await installed.text()).toBe(true);

  const session = await acp("session/new", {
    spaceId,
    visibility: "space",
    title: "Desk",
  });
  return { spaceId, sessionId: (await session.json()).result.sessionId as string };
}

/** Asks the bot, and decides the first approval that comes up. */
async function ask(chat: { spaceId: string; sessionId: string }, approved: boolean) {
  const prompt = [{ type: "text", text: "Close ticket T-1" }];
  const response = await acp("session/prompt", { ...chat, prompt });
  if (!response.body) throw new Error("The prompt was not answered with a stream");
  let transcript = "";
  let isDecided = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    transcript += chunk;
    const id = /"type":"approval_request","id":"([^"]+)"/.exec(transcript)?.[1];
    if (!id || isDecided) continue;
    isDecided = true;
    expect(mcpCalls.some((call) => call.method === "tools/call")).toBe(false);
    const decided = await post(
      `/api/v1/spaces/${chat.spaceId}/chat/sessions/${chat.sessionId}/approvals`,
      { id, approved },
    );
    expect(decided.status, await decided.text()).toBe(200);
  }
  return { isDecided };
}

const toolCalls = () => mcpCalls.filter((call) => call.method === "tools/call");

describe("an extension's MCP server", () => {
  it("is called once a person approved it", async () => {
    const { isDecided } = await ask(await spaceWithTracker(), true);
    expect(isDecided).toBe(true);
    expect(toolCalls().map(({ params }) => [params.name, params.arguments])).toEqual([
      ["close_ticket", { id: "T-1" }],
    ]);
    expect(toolResults[1]).toBe("Ticket T-1 is closed.");
  });

  it("is not called when the person denies it", async () => {
    const { isDecided } = await ask(await spaceWithTracker(), false);
    expect(isDecided).toBe(true);
    expect(toolCalls()).toEqual([]);
    expect(toolResults[0]).toContain("Denied by");
  });
});
