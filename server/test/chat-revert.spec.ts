import type { Subprocess } from "bun";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createApiRequest,
  startTestServer,
  testBaseUrl,
  waitForServer,
} from "./helpers/server.ts";

/**
 * Rewinding a bot chat to one of your messages hides it and everything after
 * it — from the transcript, the bot's context and the thread list — and hands
 * the message back to edit.
 */

process.env.AUTH_SECRET ??= "chat-revert-test-secret-do-not-use-in-production";

const PORT = 7593;
const BASE_URL = testBaseUrl(PORT);
const apiRequest = createApiRequest(BASE_URL);

type OllamaMessage = { role: string; content: string };
type Row = {
  seq: number;
  role: string;
  authorId: string | null;
  content: string;
  metadata: Record<string, unknown>;
};

/** What the fake model was asked, in order. */
let requests: OllamaMessage[][] = [];
let hung: Promise<void>;
let markHung: () => void;

beforeEach(() => {
  requests = [];
  hung = new Promise((resolve) => {
    markHung = resolve;
  });
});

/** Answers every round with what it was last asked, unless asked to hang. */
const model = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(request) {
    const body = (await request.json()) as { messages: OllamaMessage[] };
    requests.push(body.messages);
    const asked = body.messages
      .filter((message) => message.role === "user" && message.content.includes(": "))
      .at(-1)?.content;
    if (asked?.includes("HANG")) {
      markHung();
      return new Response(new ReadableStream({ start() {} }));
    }
    return new Response(
      `${JSON.stringify({
        message: { role: "assistant", content: `Answer to ${asked}` },
        done: true,
      })}\n`,
    );
  },
});

let server: Subprocess;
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
  }) as Subprocess;
  await waitForServer(BASE_URL);
  const created = await apiRequest("/api/v1/spaces", {
    method: "POST",
    body: JSON.stringify({ name: "Revert", slug: "revert" }),
  });
  expect(created.status).toBe(201);
  spaceId = (await created.json()).space.id;
});

afterAll(() => {
  server?.kill("SIGKILL");
  model.stop(true);
});

async function acp(method: string, params: Record<string, unknown>) {
  return await apiRequest("/api/v1/chat/acp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { spaceId, ...params } }),
  });
}

async function newChannel(): Promise<string> {
  const response = await acp("session/new", { visibility: "space", title: "Helper" });
  return (await response.json()).result.sessionId;
}

/** Posts and reads the round's stream to its end. */
async function post(sessionId: string, text: string): Promise<void> {
  const response = await acp("session/prompt", { sessionId, prompt: [{ text }] });
  expect(response.status).toBe(200);
  await response.text();
}

async function rows(sessionId: string): Promise<Row[]> {
  const response = await apiRequest(
    `/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/messages`,
  );
  expect(response.status).toBe(200);
  return (await response.json()).messages;
}

async function revert(sessionId: string, seq: number): Promise<Response> {
  return await apiRequest(`/api/v1/spaces/${spaceId}/chat/sessions/${sessionId}/revert`, {
    method: "POST",
    body: JSON.stringify({ seq }),
  });
}

const seqOf = (list: Row[], content: string) => {
  const row = list.find((candidate) => candidate.content === content);
  if (!row) throw new Error(`No row "${content}"`);
  return row.seq;
};

describe("rewinding a bot chat", () => {
  it("hides the message and what followed, from the transcript and the bot", async () => {
    const channelId = await newChannel();
    await post(channelId, "first question");
    await post(channelId, "second question");

    const response = await revert(channelId, seqOf(await rows(channelId), "second question"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ content: "second question", attachments: [] });

    // Only the first exchange is left.
    expect((await rows(channelId)).map((row) => row.content)).toEqual([
      "first question",
      expect.stringContaining("Answer to"),
    ]);

    // The next round reads the first exchange, and nothing of the rewound one.
    await post(channelId, "edited question");
    const asked = (requests.at(-1) ?? []).map((message) => message.content).join("\n");
    expect(asked).toContain("first question");
    expect(asked).toContain("edited question");
    expect(asked).not.toContain("second question");
    expect((await rows(channelId)).map((row) => row.content)).toEqual([
      "first question",
      expect.stringContaining("first question"),
      "edited question",
      expect.stringContaining("edited question"),
    ]);
  }, 60_000);

  it("stops a round that is still answering the message", async () => {
    const channelId = await newChannel();
    void acp("session/prompt", { sessionId: channelId, prompt: [{ text: "HANG on this" }] }).then(
      (response) => response.text(),
    );
    await hung;

    const response = await revert(channelId, seqOf(await rows(channelId), "HANG on this"));
    expect(response.status).toBe(200);

    // Nothing is left, not even the "Response stopped." of the cancelled round.
    expect(await rows(channelId)).toEqual([]);
    const listed = await apiRequest(`/api/v1/spaces/${spaceId}/chat/sessions`);
    const channel = (await listed.json()).sessions.find(
      (session: { id: string }) => session.id === channelId,
    );
    expect(channel.running).toBe(false);
  }, 60_000);

  it("hides threads replying to a rewound message", async () => {
    const channelId = await newChannel();
    await post(channelId, "thread me");
    const opened = await acp("session/new", {
      visibility: "space",
      parentSessionId: channelId,
      threadRootSeq: seqOf(await rows(channelId), "thread me"),
    });
    const threadId = (await opened.json()).result.sessionId as string;
    await post(threadId, "in the thread");

    const threads = async () => {
      const response = await apiRequest(
        `/api/v1/spaces/${spaceId}/chat/sessions?parent=${channelId}`,
      );
      return (await response.json()).sessions.map((session: { id: string }) => session.id);
    };
    expect(await threads()).toEqual([threadId]);

    expect((await revert(channelId, seqOf(await rows(channelId), "thread me"))).status).toBe(
      200,
    );
    expect(await threads()).toEqual([]);
  }, 60_000);

  it("rewinds only to a message of your own", async () => {
    const channelId = await newChannel();
    const event = await apiRequest(
      `/api/v1/spaces/${spaceId}/chat/sessions/${channelId}/events`,
      {
        method: "POST",
        body: JSON.stringify({ source: "github", text: "a push", wake: false }),
      },
    );
    expect(event.status).toBeLessThan(300);

    const response = await revert(channelId, seqOf(await rows(channelId), "a push"));
    expect(response.status).toBe(403);
    expect((await rows(channelId)).map((row) => row.content)).toEqual(["a push"]);
  }, 60_000);
});
