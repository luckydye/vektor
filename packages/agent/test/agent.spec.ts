import {
  type AgentEvent,
  type AgentFetch,
  type AgentOptions,
  type AgentTool,
  AgentTurnError,
  type AIProvider,
  bashTool,
  type ChatMessage,
  createAgent,
  javascriptTool,
  proxyChatCompletion,
  ToolFailure,
} from "@vektorapp/agent";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPantryAgent } from "#agent-example/pantry.ts";
import { runNativeScript } from "../../../server/src/services/bun/scripts.ts";

type Reply = {
  text?: string;
  thinking?: string;
  calls?: Array<{ name: string; args: unknown }>;
};
type ModelRequest = {
  path: string;
  headers: Headers;
  // biome-ignore lint/suspicious/noExplicitAny: the body has the shape of whichever provider is called
  body: any;
};
type Script =
  | Reply
  | number
  | Response
  | ((request: ModelRequest) => Reply | Promise<Reply>);

/** What the model answers, one entry per request; a number is an HTTP failure. */
let script: Script[] = [];
let requests: ModelRequest[] = [];

function ollamaReply({ text = "", calls = [] }: Reply): Response {
  const lines = [
    ...[...text].map((content) => ({ message: { content } })),
    ...calls.map(({ name, args }, index) => ({
      message: { tool_calls: [{ function: { index, name, arguments: args } }] },
    })),
    { message: {}, done: true },
  ];
  return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
}

function anthropicReply({ text, calls = [] }: Reply): Response {
  const events = [
    ...(text
      ? [{ type: "content_block_delta", delta: { type: "text_delta", text } }]
      : []),
    ...calls.flatMap(({ name, args }, index) => [
      {
        type: "content_block_start",
        content_block: { type: "tool_use", id: `call-${requests.length}-${index}`, name },
      },
      ...(JSON.stringify(args).match(/.{1,8}/g) ?? []).map((partial_json) => ({
        type: "content_block_delta",
        delta: { type: "input_json_delta", partial_json },
      })),
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: calls.length ? "tool_use" : "end_turn" },
    },
  ];
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
  );
}

function responsesReply({ text = "" }: Reply): Response {
  const event = { type: "response.output_text.delta", delta: text };
  return new Response(`data: ${JSON.stringify(event)}\n\n`);
}

function chatCompletionsReply(
  { text, thinking, calls = [] }: Reply,
  thinkingField: string,
): Response {
  const deltas = [
    ...[...(thinking ?? "")].map((char) => ({ [thinkingField]: char })),
    ...(text ? [{ content: text }] : []),
    ...calls.map(({ name, args }, index) => ({
      tool_calls: [
        {
          index,
          id: `call-${requests.length}-${index}`,
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    })),
  ];
  return new Response(
    deltas
      .map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`)
      .join(""),
  );
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(incoming) {
    const { pathname: path } = new URL(incoming.url);
    if (path === "/website") return new Response("a website");
    const request = { path, headers: incoming.headers, body: await incoming.json() };
    requests.push(request);
    const next = script.shift();
    if (next === undefined) throw new Error("The model was asked once too often");
    if (typeof next === "number") return new Response("no", { status: next });
    if (next instanceof Response) return next;
    const reply = typeof next === "function" ? await next(request) : next;
    if (path.endsWith("/messages")) return anthropicReply(reply);
    if (path.endsWith("/chat/completions")) {
      const field = path.startsWith("/api/v1/") ? "reasoning" : "reasoning_content";
      return chatCompletionsReply(reply, field);
    }
    return path.endsWith("/responses") ? responsesReply(reply) : ollamaReply(reply);
  },
});
const origin = `http://127.0.0.1:${server.port}`;
afterAll(() => server.stop(true));

beforeEach(() => {
  script = [];
  requests = [];
});

/** Leads every provider to the fake server. */
const fakeFetch: AgentFetch = (url, init) =>
  fetch(`${origin}${new URL(url).pathname}`, init);

const ollama: AIProvider = { provider: "ollama", baseUrl: origin, model: "test" };
const anthropic: AIProvider = { provider: "anthropic", apiKey: "key", model: "test" };
const say = (content: string): ChatMessage[] => [{ role: "user", content }];

const agentWith = (options: Partial<AgentOptions> = {}) =>
  createAgent({
    provider: ollama,
    instructions: "Be helpful.",
    tools: [bashTool()],
    fetch: fakeFetch,
    workspace: { fetch: fakeFetch, loadShell: () => import("just-bash") },
    ...options,
  });

describe("the pantry example", () => {
  it("answers with the help of its tools", async () => {
    script = [
      { calls: [{ name: "check_pantry", args: {} }] },
      {
        calls: [
          { name: "take", args: { ingredient: "eggs", amount: 2 } },
          { name: "take", args: { ingredient: "milk", amount: 1 } },
        ],
      },
      { text: "Scrambled eggs, without milk." },
    ];
    const pantry = { eggs: 6 };
    const events: AgentEvent[] = [];
    const session = await createPantryAgent(ollama, pantry).session();
    const result = await session.prompt(say("Cook something"), {
      onEvent: (event) => void events.push(event),
    });

    expect(result.content).toBe("Scrambled eggs, without milk.");
    expect(pantry.eggs).toBe(4);
    const results = events.filter((event) => event.type === "tool_result");
    expect(results.map(({ content, isError }) => [content, isError])).toEqual([
      ['{"eggs":6}', false],
      ['{"left":4}', false],
      ["There are only 0 milk left.", true],
    ]);
    expect(result.messages.map((message) => message.role)).toEqual([
      "assistant",
      "tool",
      "assistant",
      "tool",
      "tool",
      "assistant",
    ]);
    expect(requests[0]?.body.messages).toEqual([
      { role: "system", content: expect.stringContaining("kitchen") },
      { role: "user", content: "Cook something" },
    ]);
  });

  it("is stopped by its own step", async () => {
    script = Array.from({ length: 20 }, () => ({
      calls: [{ name: "check_pantry", args: {} }],
    }));
    const session = await createPantryAgent(ollama, {}).session();
    const result = await session.prompt(say("Cook something"));
    expect(result.content).toBe("This takes too long, let us start over.");
    expect(result.messages.at(-1)?.content).toBe(result.content);
  });
});

describe("a turn", () => {
  it("retries an empty reply twice, then fails with what it had done", async () => {
    script = [{}, { text: "Here." }];
    const events: string[] = [];
    const session = await agentWith().session();
    const answered = await session.prompt(say("Hello"), {
      onEvent: (event) => void events.push(event.type),
    });
    expect(answered.content).toBe("Here.");
    expect(events[0]).toBe("status");

    script = [{ calls: [{ name: "bash", args: { command: "echo done" } }] }, {}, {}, {}];
    const error = await session.prompt(say("Hello")).catch((reason) => reason);
    expect(error).toBeInstanceOf(AgentTurnError);
    expect(error.message).toContain("empty response 3 times");
    expect(error.messages[1].content).toBe("done");
  });

  it("goes on from the last message it stored", async () => {
    script = [
      { calls: [{ name: "bash", args: { command: "echo first" } }] },
      401,
      { text: "Finished." },
    ];
    const stored: ChatMessage[] = [];
    const agent = agentWith();
    const before = await agent.session();
    const onStep = (messages: ChatMessage[]) => {
      stored.splice(0, stored.length, ...messages);
    };
    await expect(before.prompt(say("Work"), { onStep })).rejects.toThrow("401");
    expect(stored.map((message) => message.role)).toEqual(["assistant", "tool"]);

    const after = await agent.session();
    const result = await after.prompt([...say("Work"), ...stored]);
    expect(result.content).toBe("Finished.");

    script = [{ text: "Answered." }];
    const cutOff = [...say("Work"), stored[0] as ChatMessage];
    const resumed = await after.prompt(cutOff);
    expect(resumed.messages[0]).toMatchObject({ role: "tool", content: "first" });
  });

  it("adds a context note and keeps it in the conversation", async () => {
    script = [{ text: "Noon." }];
    const session = await agentWith({ context: "It is 12:00." }).session();
    const { messages } = await session.prompt(say("What time is it?"));
    expect(messages[0]).toEqual({ role: "user", content: "It is 12:00." });
    expect(requests[0]?.body.messages.at(-1).content).toBe("It is 12:00.");
  });

  it("stops when it is cancelled", async () => {
    const controller = new AbortController();
    script = [
      async () => {
        controller.abort();
        return { text: "too late" };
      },
    ];
    const session = await agentWith().session();
    await expect(
      session.prompt(say("Hello"), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("waits for a provider that is overloaded and settles the tokens it reserved", async () => {
    script = [503, { text: "Back." }];
    const settled: Array<number | undefined> = [];
    const session = await agentWith({
      reserveTokens: async () => async (tokens) => void settled.push(tokens),
    }).session();
    expect((await session.prompt(say("Hello"))).content).toBe("Back.");
    expect(settled).toEqual([expect.any(Number)]);

    const refused = agentWith({
      reserveTokens: () => Promise.reject(new Error("No tokens left")),
    });
    const poor = await refused.session();
    await expect(poor.prompt(say("Hello"))).rejects.toThrow("No tokens left");
    expect(requests).toHaveLength(2);
  });
});

describe("a rate limit", () => {
  const limited = (retryAfter: string) =>
    new Response("slow down", { status: 429, headers: { "Retry-After": retryAfter } });

  it("waits as long as the provider asks and says so", async () => {
    script = [limited("2"), { text: "Back." }];
    const events: AgentEvent[] = [];
    const session = await agentWith().session();
    const started = Date.now();
    const { content } = await session.prompt(say("Hello"), {
      onEvent: (event) => void events.push(event),
    });
    expect(content).toBe("Back.");
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
    expect(events[0]).toEqual({
      type: "status",
      text: "Ollama is limiting requests, trying again in 2s.",
    });
  });

  it("fails at once when the wait is too long", async () => {
    script = [limited("7200")];
    const session = await agentWith().session();
    await expect(session.prompt(say("Hello"))).rejects.toThrow("Try again in 2 hours.");
    expect(requests).toHaveLength(1);
  });
});

describe("tools", () => {
  it("streams arguments into a tool while the model writes them", async () => {
    const seen: string[] = [];
    const draw: AgentTool = {
      name: "draw",
      description: "Draw shapes",
      parameters: { type: "object", properties: {} },
      stream: () => ({
        push: (delta) => void seen.push(delta),
        async finish(args) {
          expect(seen.join("")).toBe(args);
          throw new ToolFailure({ drawn: 1, failed: 1 });
        },
        cancel: () => void seen.push("cancelled"),
      }),
    };
    script = [
      { calls: [{ name: "draw", args: { shapes: ["circle", "square"] } }] },
      { text: "One of them worked." },
    ];
    const events: AgentEvent[] = [];
    const session = await agentWith({ provider: anthropic, tools: [draw] }).session();
    await session.prompt(say("Draw"), { onEvent: (event) => void events.push(event) });

    expect(seen.length).toBeGreaterThan(3);
    expect(seen.at(-1)).toBe("cancelled");
    expect(events).toContainEqual(
      expect.objectContaining({ content: '{"drawn":1,"failed":1}', isError: true }),
    );
  });

  it("shows the model an image and lets a tool end the turn", async () => {
    const look: AgentTool = {
      name: "look",
      description: "Look",
      parameters: { type: "object", properties: {} },
      run: () => ({
        kind: "image",
        mediaType: "image/png",
        data: "iVBORw0KGgo=",
        key: "aa/view.png",
        description: "The view.",
      }),
    };
    const leave: AgentTool = {
      name: "leave",
      description: "Leave",
      parameters: { type: "object", properties: {} },
      run(_args, { endTurn }) {
        endTurn("Goodbye!");
        return "Left.";
      },
    };
    script = [
      { calls: [{ name: "look", args: {} }] },
      { calls: [{ name: "leave", args: {} }] },
    ];
    const tools = [look, leave];
    const session = await agentWith({ provider: anthropic, tools }).session();
    const { content, messages } = await session.prompt(say("Look, then leave"));

    expect(content).toBe("Goodbye!");
    expect(requests[1]?.body.messages.at(-1).content[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
    });
    const image = messages.find((message) => message.imageAttachments);
    expect(image?.imageAttachments).toEqual([
      { key: "aa/view.png", mediaType: "image/png" },
    ]);
    expect(image).not.toHaveProperty("images");
    expect(messages.at(-1)).toEqual({ role: "assistant", content: "Goodbye!" });
  });

  it("clips long results in the middle and reports unknown tools", async () => {
    script = [
      {
        calls: [
          {
            name: "bash",
            args: { command: "echo BEGIN; printf 'x%.0s' $(seq 8000); echo; echo END" },
          },
          { name: "js-exec", args: {} },
        ],
      },
      { text: "Done." },
    ];
    const session = await agentWith().session();
    const { messages } = await session.prompt(say("Print a lot"));
    const [, long, unknown] = messages.map((message) => message.content ?? "");
    expect(long).toMatch(/^BEGIN\n/);
    expect(long).toContain("middle characters not shown");
    expect(long).toMatch(/\nEND$/);
    expect(long?.length).toBeLessThan(6_500);
    expect(unknown).toContain('Unknown tool "js-exec"');
  });

  it("works in parallel through sub-agents that report back", async () => {
    const answer = (request: ModelRequest): Reply => {
      const { messages } = request.body;
      const task = messages.find((m: ChatMessage) => m.role === "user").content;
      if (task !== "Count everything") {
        expect(messages[0].content).toBe("Count and report.");
        const names = request.body.tools.map(
          (tool: { function: { name: string } }) => tool.function.name,
        );
        expect(names).toEqual(["bash", "send_message"]);
        return { text: `${task}: 3` };
      }
      const rounds = messages.filter((m: ChatMessage) => m.role === "assistant").length;
      if (rounds === 0) {
        const start = (task: string) => ({ name: "start_subagent", args: { task } });
        return { calls: [start("Count apples"), start("Count pears")] };
      }
      return rounds === 1
        ? { calls: [{ name: "wait_subagents", args: {} }] }
        : { text: "Six." };
    };
    script = Array.from({ length: 5 }, () => answer);
    const session = await agentWith({
      subagents: { instructions: "Count and report." },
    }).session();
    const { content, messages } = await session.prompt(say("Count everything"));
    expect(content).toBe("Six.");
    const report = messages.filter((message) => message.role === "tool").at(-1);
    expect(report?.content).toContain("Count apples: 3");
    expect(report?.content).toContain("Count pears: 3");
  });
});

describe("the workspace", () => {
  it("shares files between shell and scripts, which can call the host", async () => {
    const session = await agentWith({
      tools: [bashTool(), javascriptTool()],
      workspace: {
        fetch: fakeFetch,
        loadShell: () => import("just-bash"),
        javascript: {
          run: runNativeScript,
          functions: (bash) => ({
            whereAmI: async (name) => `${name} is in ${bash.getCwd()}`,
          }),
        },
      },
    }).session();
    const code = `
      const text = await readFile("note.txt");
      await writeFile("shout.txt", text.toUpperCase());
      const site = await (await fetch("https://example.com/website")).text();
      return { where: await whereAmI("bot"), site };
    `;
    script = [
      {
        calls: [
          { name: "bash", args: { command: "cat > note.txt <<'EOF'\n$HOME `hi`\nEOF" } },
          { name: "javascript", args: { code } },
          {
            name: "bash",
            args: { command: "cat shout.txt; curl -s https://example.com/website" },
          },
        ],
      },
      { text: "Done." },
    ];
    const { messages } = await session.prompt(say("Work"));
    session.dispose();
    const cwd = session.workspace.bash.getCwd();
    expect(JSON.parse(messages[2]?.content ?? "").result).toEqual({
      where: `bot is in ${cwd}`,
      site: "a website",
    });
    expect(messages[3]?.content).toBe("$HOME `HI`\na website");
  });

  it("comes back from a snapshot, without what was outside home", async () => {
    const agent = agentWith();
    const { workspace } = await agent.session();
    expect(await workspace.takeSnapshot()).toBeNull();
    await workspace.bash.exec(
      "mkdir -p ~/box && cd ~/box && echo kept > a.txt && ln -s a.txt b.txt && zip c.zip a.txt && echo lost > /tmp/d.txt",
    );
    const snapshot = await workspace.takeSnapshot();
    expect(snapshot).toBeInstanceOf(Uint8Array);
    expect(await workspace.takeSnapshot()).toBeNull();

    const restored = (await agent.session({ snapshot })).workspace;
    expect(await restored.takeSnapshot()).toBeNull();
    const look = await restored.bash.exec(
      "cat ~/box/b.txt; ls /tmp; unzip ~/box/c.zip -l",
    );
    expect(look.stdout).toBe("kept\n         5 a.txt\n");
  });
});

describe("providers", () => {
  const image: ChatMessage[] = [
    {
      role: "user",
      content: "What is shown?",
      images: [{ mediaType: "image/png", data: "iVBORw0KGgo=" }],
    },
  ];
  const openCode = (model: string): AIProvider => ({
    provider: "opencode",
    apiKey: "key",
    model,
  });

  it("picks the protocol by model and sends images in its shape", async () => {
    script = [{ text: "A cat." }, { text: "A cat." }];
    const session = await agentWith({ tools: [] }).session();
    await session.prompt(image, { provider: openCode("claude-sonnet-4-6") });
    await session.prompt(image, { provider: openCode("gpt-5.4") });

    expect(requests.map((request) => request.path)).toEqual([
      "/inference/anthropic/v1/messages",
      "/inference/openai/v1/responses",
    ]);
    expect(requests[0]?.body.messages[0].content[1].source.data).toBe("iVBORw0KGgo=");
    expect(requests[1]?.body.input[1].content[1]).toEqual({
      type: "input_image",
      image_url: "data:image/png;base64,iVBORw0KGgo=",
    });
    await expect(
      session.prompt(image, { provider: openCode("glm-5.2") }),
    ).rejects.toThrow("does not support image input");
  });

  it.each([
    { provider: "openrouter", returned: "Look first." },
    { provider: "hetzner", returned: "Look first." },
    { provider: "opencode", returned: "Look first." },
    { provider: "opencode-go", returned: "Look first." },
    { provider: "openai", returned: undefined },
  ] as const)("keeps the reasoning between requests to $provider", async (example) => {
    script = [
      { thinking: "Look first.", calls: [{ name: "bash", args: { command: "ls" } }] },
      { text: "Done." },
    ];
    const events: AgentEvent[] = [];
    const session = await agentWith({
      provider: { provider: example.provider, apiKey: "key", model: "deepseek-flash" },
    }).session();
    await session.prompt(say("Go"), { onEvent: (event) => void events.push(event) });

    const thought = events.flatMap((event) =>
      event.type === "thinking" ? [event.text] : [],
    );
    expect(thought.join("")).toBe("Look first.");
    const sent = requests[1]!.body.messages.find(
      (message: { role: string }) => message.role === "assistant",
    );
    const field = example.provider === "hetzner" ? "reasoning" : "reasoning_content";
    expect(sent[field]).toBe(example.returned);
    expect(sent).not.toHaveProperty("thinking");
  });

  it("reaches Workers AI through the configured Cloudflare account", async () => {
    let request: { url: string; init: RequestInit } | undefined;
    await proxyChatCompletion({
      fetch: async (url, init) => {
        request = { url: String(url), init };
        return Response.json({ choices: [] });
      },
      provider: {
        provider: "cloudflare",
        apiKey: "key",
        accountId: "account",
        model: "@cf/test",
      },
      body: { messages: [{ role: "user", content: "Hi" }] },
      signal: new AbortController().signal,
    });
    expect(request?.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/account/ai/v1/chat/completions",
    );
    expect(new Headers(request?.init.headers).get("Authorization")).toBe("Bearer key");
    expect(JSON.parse(String(request?.init.body)).model).toBe("@cf/test");
  });

  it("gives a proxied OpenCode Go request the session it requires", async () => {
    let request: { url: string; init: RequestInit } | undefined;
    await proxyChatCompletion({
      fetch: async (url, init) => {
        request = { url: String(url), init };
        return Response.json({ choices: [] });
      },
      provider: { provider: "opencode-go", apiKey: "key", model: "test" },
      body: { messages: [{ role: "user", content: "Hi" }] },
      signal: new AbortController().signal,
    });
    expect(request?.url).toBe(
      "https://opencode.ai/inference/go/openai/v1/chat/completions",
    );
    expect(new Headers(request?.init.headers).get("x-opencode-session")).toBeTruthy();
  });

  it("translates OpenAI-shaped requests for Anthropic and the answer back", async () => {
    const complete = async (body: Record<string, unknown>) => {
      let sent: Record<string, unknown> = {};
      const response = await proxyChatCompletion({
        fetch: async (_url, init) => {
          sent = JSON.parse(String(init.body));
          return Response.json({
            id: "msg-1",
            content: [{ type: "text", text: "cut o" }],
            stop_reason: "max_tokens",
          });
        },
        provider: { provider: "anthropic", apiKey: "key", model: "test" },
        body,
        signal: new AbortController().signal,
      });
      return { sent, answer: await response.json() };
    };

    const { sent, answer } = await complete({
      messages: [
        { role: "system", content: "Rate the page." },
        { role: "user", content: "<page>" },
        { role: "assistant", content: "**Rating**\nIt saves to" },
        { role: "user", content: "Resume from where you stopped." },
      ],
    });
    expect(sent).toEqual({
      model: "test",
      max_tokens: 32_000,
      system: "Rate the page.",
      messages: [
        { role: "user", content: "<page>" },
        { role: "assistant", content: "**Rating**\nIt saves to" },
        { role: "user", content: "Resume from where you stopped." },
      ],
      stream: false,
      cache_control: { type: "ephemeral" },
    });
    expect(answer.choices[0]).toMatchObject({
      message: { content: "cut o" },
      finish_reason: "length",
    });

    const messages = [{ role: "user", content: "Hello" }];
    const tuned = {
      max_tokens: 64_000,
      output_config: { effort: "low" },
      thinking: { type: "disabled" },
    };
    expect((await complete({ messages, ...tuned })).sent).toMatchObject(tuned);
    expect((await complete({ messages, max_tokens: 0 })).sent.max_tokens).toBe(32_000);
  });
});
