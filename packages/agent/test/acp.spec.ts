import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@vektorapp/agent";
import {
  type AcpConnection,
  type AcpTurnEnd,
  acpHttpClient,
  acpStreamResponse,
  acpUpdateReader,
  toAcpUpdate,
} from "@vektorapp/agent/acp";
import {
  openAcpSession,
  type PermissionPolicy,
  spawnTransport,
} from "@vektorapp/agent/acp/process";
import { zipSync } from "fflate";
import { InMemoryFs } from "just-bash";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { answerPermission } from "../src/acp/permissions.ts";
import { unzipCommand } from "../src/workspace/zip.ts";

const AGENT = new URL("./fixtures/acpAgent.ts", import.meta.url).pathname;

describe("over HTTP", () => {
  let run: (connection: AcpConnection) => Promise<AcpTurnEnd>;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { id, method, params } = (await request.json()) as {
        id: string;
        method: string;
        params: { sessionId: string };
      };
      if (method === "session/new") {
        return Response.json({ jsonrpc: "2.0", id, result: { sessionId: "one" } });
      }
      if (method === "session/load") return new Response("No such turn", { status: 404 });
      return acpStreamResponse({ id, sessionId: params.sessionId }, run);
    },
  });
  const client = acpHttpClient(`http://127.0.0.1:${server.port}/`);
  afterAll(() => server.stop(true));

  const prompt = async (signal?: AbortSignal) =>
    await client.stream("session/prompt", { sessionId: "one" }, signal);

  it("brings events over unchanged, and the host's own notifications", async () => {
    const events: AgentEvent[] = [
      { type: "status", text: "Trying again" },
      { type: "thinking", text: "hm" },
      { type: "text", text: "a\n\ndata: [DONE]" },
      {
        type: "tool_call",
        toolCallId: "1",
        toolName: "read_file",
        toolArguments: '{"path":"ä"}',
      },
      {
        type: "tool_result",
        toolCallId: "1",
        toolName: "read_file",
        content: "nope",
        isError: true,
      },
    ];
    run = async ({ update, notify }) => {
      for (const event of events) update(toAcpUpdate(event));
      notify("host/screen", { id: 7 });
      return "end_turn";
    };
    const readUpdate = acpUpdateReader();
    const received: unknown[] = [];
    const ended = await (await prompt()).read({
      onUpdate: (update) => received.push(readUpdate(update)),
      onNotification: (method, params) => received.push([method, params]),
    });
    expect(received).toEqual([...events, ["host/screen", { id: 7 }]]);
    expect(ended).toBe("end_turn");
  });

  it("tells a stopped, a failed and a cut off turn apart", async () => {
    const read = async () => (await prompt()).read({ onUpdate: () => {} });
    run = async () => "cancelled";
    expect(await read()).toBe("cancelled");
    run = async () => {
      throw new Error("The model is down");
    };
    await expect(read()).rejects.toThrow("The model is down");
    await expect(client.stream("session/load", {})).rejects.toThrow("No such turn");
    expect(await client.call("session/new", {})).toEqual({ sessionId: "one" });
  });

  it("tells the host when the client goes away", async () => {
    let gone: () => void = () => {};
    const left = new Promise<void>((resolve) => {
      gone = resolve;
    });
    run = async ({ update, signal }) => {
      update(toAcpUpdate({ type: "text", text: "hi" }));
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve()),
      );
      gone();
      return "end_turn";
    };
    const controller = new AbortController();
    const stream = await prompt(controller.signal);
    await expect(stream.read({ onUpdate: () => controller.abort() })).rejects.toThrow();
    await left;
  });
});

describe("with an agent process", () => {
  const open: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((session) => session.close()));
  });

  async function start(policy: Partial<PermissionPolicy> = {}) {
    const session = await openAcpSession(spawnTransport(["bun", AGENT]), {
      cwd: "/work",
      mcpServers: [],
      policy: {
        workdir: "/work",
        readonly: false,
        autoApprove: false,
        allowShell: false,
        confirm: async () => true,
        ...policy,
      },
    });
    open.push(session);
    return {
      session,
      async ask(text: string) {
        const readUpdate = acpUpdateReader();
        const events: Array<AgentEvent | null> = [];
        const ended = await session.prompt(text, (update) =>
          events.push(readUpdate(update)),
        );
        return { ended, events };
      },
    };
  }

  it("streams an answer", async () => {
    const { ask } = await start();
    expect(await ask("hello")).toEqual({
      ended: "end_turn",
      events: [
        { type: "thinking", text: "hm" },
        { type: "text", text: "echo hello" },
      ],
    });
  });

  it("answers permission requests from the policy, and asks when it has to", async () => {
    const questions: string[] = [];
    const { ask } = await start({
      confirm: async (question) => {
        questions.push(question);
        return true;
      },
    });
    const { events } = await ask("edit src/a.ts");
    expect(events.at(-2)).toMatchObject({
      toolName: "Edit",
      content: "Edited src/a.ts",
      isError: false,
    });
    expect(events.at(-1)).toEqual({ type: "text", text: "edited" });
    expect(questions).toEqual(["Allow Edit?"]);

    const outside = await ask("edit ../secret");
    expect(outside.events.at(-1)).toEqual({ type: "text", text: "refused" });
    expect(questions).toHaveLength(1);

    const readonly = await start({ readonly: true, autoApprove: true });
    const { events: refused } = await readonly.ask("edit src/a.ts");
    expect(refused.at(-1)).toEqual({ type: "text", text: "refused" });
  });

  it("can be cancelled, and reports a refusal and an exit as failures", async () => {
    const { session, ask } = await start();
    const ended = await session.prompt("wait", () => session.cancel());
    expect(ended).toBe("cancelled");
    await expect(ask("refuse")).rejects.toThrow("refused the task");
    await expect(ask("exit")).rejects.toThrow("process exited");
  });
});

describe("ACP permission policy & workspace ZIP hardening", () => {
  const options = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "reject", kind: "reject_once" },
  ];

  it("rejects symlinks escaping workdir, rejects 'other'/'fetch' in readonly mode, and asks when locations are omitted", async () => {
    const workdir = mkdtempSync(join(tmpdir(), "acp-perm-"));
    const outside = mkdtempSync(join(tmpdir(), "acp-outside-"));
    try {
      symlinkSync(outside, join(workdir, "escape"));
      const asked: string[] = [];
      const basePolicy = {
        workdir,
        readonly: false,
        autoApprove: true,
        allowShell: false,
        confirm: async (q: string) => {
          asked.push(q);
          return false;
        },
      };

      const symlinkRes = await answerPermission(basePolicy, {
        toolCall: { kind: "read", locations: [{ path: "escape/secret.txt" }] },
        options,
      });
      expect(symlinkRes.outcome).toEqual({ outcome: "selected", optionId: "reject" });

      for (const kind of ["other", "fetch"]) {
        const roRes = await answerPermission(
          { ...basePolicy, readonly: true },
          { toolCall: { kind, locations: [{ path: "inside.txt" }] }, options },
        );
        expect(roRes.outcome).toEqual({ outcome: "selected", optionId: "reject" });
      }

      const noLocRes = await answerPermission(basePolicy, {
        toolCall: { kind: "edit", title: "Edit without location" },
        options,
      });
      expect(asked).toContain("Allow Edit without location?");
      expect(noLocRes.outcome).toEqual({ outcome: "selected", optionId: "reject" });

      const mcpPolicy = { ...basePolicy, allowMcp: true, mcpServers: ["vektor"] };
      const agyMcpRes = await answerPermission(mcpPolicy, {
        toolCall: { kind: "execute", title: "MCP Tool list_series" },
        options,
      });
      expect(agyMcpRes.outcome).toEqual({ outcome: "selected", optionId: "allow" });

      const prefixedMcpRes = await answerPermission(mcpPolicy, {
        toolCall: { kind: "execute", title: "vektor/list_series" },
        options,
      });
      expect(prefixedMcpRes.outcome).toEqual({ outcome: "selected", optionId: "allow" });

      const shellRes = await answerPermission(mcpPolicy, {
        toolCall: { kind: "execute", title: "Run ls" },
        options,
      });
      expect(shellRes.outcome).toEqual({ outcome: "selected", optionId: "reject" });
    } finally {
      rmSync(workdir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("blocks zip-slip entries escaping destination in unzipCommand", async () => {
    const fs = new InMemoryFs();
    await fs.mkdir("/work/sub", { recursive: true });
    const archive = zipSync({ "../escaped.txt": new TextEncoder().encode("pwn") });
    await fs.writeFile("/work/sub/evil.zip", archive, "binary");
    const result = await unzipCommand.execute(["evil.zip", "-d", "/work/sub/out"], {
      fs,
      cwd: "/work/sub",
      env: new Map(),
      stdin: "",
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("escapes destination");
    expect(await fs.exists("/work/sub/escaped.txt")).toBe(false);
  });
});
