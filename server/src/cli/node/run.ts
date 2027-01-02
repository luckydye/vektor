import { hostname, platform } from "node:os";
import { resolve } from "node:path";
import type { AcpUpdate } from "@vektorapp/agent/acp";
import type { McpServer, PermissionPolicy } from "@vektorapp/agent/acp/process";
import { resolveConfig } from "#cli/resolve.ts";
import { createPortableCapabilities } from "#jobs/runtime/portable.ts";
import type {
  AgentRequest,
  JobRequest,
  PromptResult,
  RunnerHost,
} from "#runners/contract.ts";
import {
  encodeScreenMedia,
  NODE_OFFLINE_AFTER_MS,
  NODE_PING_INTERVAL_MS,
  type NodeToServerFrame,
  parseFrame,
  type ServerToNodeFrame,
} from "#runners/nodes/protocol.ts";
import { createNativeJobEngine } from "#services/bun/jobEngine.ts";
import { commandAdapter } from "./adapters.ts";
import { terminalConfirm } from "./confirm.ts";
import { environments, forgetEnvironment } from "./environments.ts";
import {
  environmentInUse,
  type ManagedOptions,
  managedAdapter,
  stopEnvironment,
} from "./managed.ts";
import type { Adapter, AdapterSession, ScreenSession } from "./types.ts";

const WS_CLOSE_UNAUTHORIZED = 4401;
const WS_CLOSE_FORBIDDEN = 4403;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_SCREEN_BUFFER_BYTES = 8 * 1024 * 1024;
const REAP_INTERVAL_MS = 60 * 60_000;

export type NodeOptions = {
  name?: string;
  workdir: string;
  maxSessions: number;
  adapters?: string[];
  commands: Record<string, string[]>;
  readonly: boolean;
  autoApprove: boolean;
  allowShell: boolean;
  managers: Record<string, string[]>;
  managed: Omit<ManagedOptions, "name" | "manager" | "host" | "inner">;
  shared: boolean;
  environmentTtlMs: number;
};

type WebSocketInit = ConstructorParameters<typeof WebSocket>[1] & {
  headers?: Record<string, string>;
};

type Connection = { host: string; token: string | undefined; spaceId: string };

function buildAdapters(options: NodeOptions, connection: Connection) {
  const available = new Map<string, Adapter>();
  for (const [name, command] of Object.entries(options.commands)) {
    available.set(name, commandAdapter(command));
  }
  for (const [name, manager] of Object.entries(options.managers)) {
    const inner = options.commands[name];
    if (!inner) {
      throw new Error(`--manager ${name} needs --cmd ${name}="<agent command>"`);
    }
    available.set(
      name,
      managedAdapter({
        ...options.managed,
        name,
        manager,
        inner,
        host: connection.host,
      }),
    );
  }

  const names = options.adapters ?? [...available.keys()];
  const missing = names.filter((name) => !available.has(name));
  if (missing.length) {
    throw new Error(
      `No adapter ${missing.join(", ")}. Available: ${[...available.keys()].join(", ")}.`,
    );
  }
  return new Map(names.map((name) => [name, available.get(name) as Adapter]));
}

function mcpServer(host: string, mcp: AgentRequest["mcp"]): McpServer {
  const env = {
    VEKTOR_HOST: host,
    VEKTOR_SPACE_ID: mcp.headers["X-Space-Id"] ?? "",
    VEKTOR_JOB_TOKEN: mcp.headers["X-Job-Token"] ?? "",
  };
  const compiled = import.meta.url.includes("$bunfs");
  return {
    name: "vektor",
    command: process.execPath,
    args: compiled ? ["mcp"] : [process.argv[1], "mcp"],
    env,
  };
}

const NO_DEADLINE_MS = 2 ** 31 - 1;

const log = (message: string) => process.stderr.write(`${message}\n`);
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

async function reapEnvironments(
  managers: Record<string, string[]>,
  stopArgs: string[],
  ttlMs: number,
): Promise<void> {
  for (const environment of environments()) {
    if (Date.now() - environment.usedAt.getTime() < ttlMs) continue;
    const manager = managers[environment.manager];
    if (!manager) continue;
    if (environmentInUse(environment.name)) continue;
    log(
      `stopping environment ${environment.name} (${environment.manager}), idle since ${environment.usedAt.toISOString()}`,
    );
    try {
      await stopEnvironment(manager, environment.id, stopArgs);
    } catch (error) {
      log(`could not stop ${environment.name}: ${message(error)}`);
      continue;
    }
    forgetEnvironment(environment.name);
  }
}

function batched<T>(send: (items: T[]) => Promise<unknown>) {
  let queue: T[] = [];
  let flight = Promise.resolve();
  return {
    push(item: T) {
      queue.push(item);
      if (queue.length > 1) return;
      flight = flight
        .then(() => {
          const items = queue;
          queue = [];
          return send(items);
        })
        .then(
          () => {},
          () => {},
        );
    },
    flushed: () => flight,
  };
}

export async function commandNode(options: NodeOptions): Promise<void> {
  const connection = await resolveConfig();
  if (!connection.token && !process.env.VEKTOR_NO_AUTH) {
    log("Not logged in; the server will refuse the node unless it runs with --no-auth.");
  }
  const adapters = buildAdapters(options, connection);
  const name = options.name ?? hostname();
  const workdir = resolve(options.workdir);
  const policy: PermissionPolicy = {
    workdir,
    readonly: options.readonly,
    autoApprove: options.autoApprove,
    allowShell: options.allowShell,
    confirm: terminalConfirm(),
  };

  const sessions = new Map<string, Promise<AdapterSession>>();
  const runs = new Map<string, () => void>();
  const screens = new Map<string, ScreenSession>();
  // The server limits jobs; a limit here could have workflows hold every slot their own jobs need.
  const jobs = createNativeJobEngine(1_000_000);
  let socket: WebSocket | null = null;

  if (options.environmentTtlMs > 0 && Object.keys(options.managers).length > 0) {
    const reap = () =>
      reapEnvironments(
        options.managers,
        options.managed.stopArgs,
        options.environmentTtlMs,
      ).catch((error) => log(`environment reap failed: ${message(error)}`));
    void reap();
    setInterval(() => void reap(), REAP_INTERVAL_MS).unref?.();
  }

  function send(frame: NodeToServerFrame) {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
  }

  function caller(host: RunnerHost, signal?: AbortSignal) {
    const url = new URL(new URL(host.url).pathname, connection.host);
    return async (callName: string, args: unknown[]) => {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${host.token}`,
        },
        body: JSON.stringify({ name: callName, args }),
        signal,
      });
      const { value, error } = (await response.json()) as {
        value?: unknown;
        error?: string;
      };
      if (error !== undefined) throw new Error(error);
      return value;
    };
  }

  async function runJob({ runId, script, inputs, host }: JobRequest) {
    const controller = new AbortController();
    runs.set(runId, () => controller.abort());
    const call = caller(host, controller.signal);
    const logs = batched<string>(async (lines) => {
      for (const line of lines) await call("log", [line]);
    });
    const local = createPortableCapabilities(
      (url, init) => fetch(url, init),
      controller.signal,
    );

    let result: { output: unknown } | { error: string };
    try {
      const output = await jobs.run(
        {
          script,
          inputs,
          timeoutMs: NO_DEADLINE_MS,
          host: {
            call: (name, args) =>
              Object.hasOwn(local, name)
                ? local[name](...(args as never[]))
                : call(name, args),
            log: logs.push,
            // The server keeps these as the job's outputs, so the result need not repeat them.
            async publish(outputs) {
              await call("output", [outputs]);
              return {};
            },
          },
        },
        controller.signal,
      );
      result = { output };
    } catch (error) {
      result = { error: message(error) };
    } finally {
      runs.delete(runId);
    }
    await logs.flushed();
    await call("result", [result]).catch(() => {});
  }

  function openSession({ sessionId, environmentId, agent, mcp }: AgentRequest) {
    const adapter = adapters.get(agent);
    if (!adapter) throw new Error(`This node has no "${agent}" agent.`);
    if (sessions.size >= options.maxSessions) {
      throw new Error(
        `This node is running its maximum of ${options.maxSessions} sessions.`,
      );
    }
    const opening = adapter.open({
      sessionId,
      environmentId,
      cwd: workdir,
      mcp: mcpServer(connection.host, mcp),
      policy,
      spaceId: mcp.headers["X-Space-Id"] ?? "",
      jobToken: mcp.headers["X-Job-Token"] ?? "",
    });
    sessions.set(sessionId, opening);
    void opening.then(
      (session) => session.screen && send({ type: "screen", sessionId }),
      () => sessions.delete(sessionId),
    );
    return opening;
  }

  async function runAgentTurn(request: AgentRequest) {
    const call = caller(request.host);
    const updates = batched<AcpUpdate>((items) => call("updates", [items]));
    let result: PromptResult;
    try {
      const session = await (sessions.get(request.sessionId) ?? openSession(request));
      runs.set(request.runId, () => session.cancel());
      result = { stopReason: await session.prompt(request.prompt, updates.push) };
    } catch (error) {
      result = { stopReason: "error", error: message(error) };
    } finally {
      runs.delete(request.runId);
    }
    await updates.flushed();
    await call("result", [result]).catch(() => {});
  }

  function closeSession(sessionId: string) {
    const opening = sessions.get(sessionId);
    sessions.delete(sessionId);
    void opening?.then((session) => session.close()).catch(() => {});
  }

  async function openScreen(sessionId: string, screenId: string) {
    const session = await sessions.get(sessionId)?.catch(() => undefined);
    if (!session?.screen) {
      send({ type: "screen.end", screenId, error: "This session has no screen." });
      return;
    }
    const screen = session.screen();
    screens.set(screenId, screen);
    try {
      for await (const chunk of screen.media) {
        if (socket?.readyState !== WebSocket.OPEN)
          throw new Error("The server went away.");
        if (socket.bufferedAmount > MAX_SCREEN_BUFFER_BYTES) {
          throw new Error("The connection is too slow for the screen.");
        }
        socket.send(encodeScreenMedia(screenId, chunk));
      }
      await screen.ended;
      send({ type: "screen.end", screenId });
    } catch (error) {
      send({ type: "screen.end", screenId, error: message(error) });
    } finally {
      screens.delete(screenId);
      screen.close();
    }
  }

  function handle(frame: ServerToNodeFrame) {
    if (frame.type === "run") {
      const { request } = frame;
      if (request.kind === "job") void runJob(request);
      else if (request.kind === "agent") void runAgentTurn(request);
      else if (request.kind === "agent.close") closeSession(request.sessionId);
    } else if (frame.type === "sessions") {
      for (const sessionId of sessions.keys()) {
        if (!frame.open.includes(sessionId)) closeSession(sessionId);
      }
    } else if (frame.type === "cancel") runs.get(frame.runId)?.();
    else if (frame.type === "screen.open")
      void openScreen(frame.sessionId, frame.screenId);
    else if (frame.type === "screen.input")
      screens.get(frame.screenId)?.input(frame.events);
    else if (frame.type === "screen.close") screens.get(frame.screenId)?.close();
  }

  function connectOnce(onConnected: () => void): Promise<number> {
    const url = `${connection.host.replace(/^http/, "ws")}/nodes/${encodeURIComponent(connection.spaceId)}`;
    return new Promise((done) => {
      const ws = new WebSocket(url, <WebSocketInit>{
        headers: connection.token ? { Authorization: `Bearer ${connection.token}` } : {},
      });
      let lastReceivedAt = Date.now();
      const heartbeat = setInterval(() => {
        if (Date.now() - lastReceivedAt > NODE_OFFLINE_AFTER_MS) {
          ws.close();
          return;
        }
        send({ type: "ping" });
      }, NODE_PING_INTERVAL_MS);

      ws.onopen = () => {
        socket = ws;
        ws.send(
          JSON.stringify({
            type: "hello",
            name,
            os: platform(),
            workdir,
            adapters: [...adapters.keys()],
            maxSessions: options.maxSessions,
            shared: options.shared,
          } satisfies NodeToServerFrame),
        );
        onConnected();
      };
      ws.onmessage = (event) => {
        lastReceivedAt = Date.now();
        const frame = parseFrame<ServerToNodeFrame>(String(event.data));
        if (frame) handle(frame);
      };
      ws.onerror = () => {};
      ws.onclose = (event) => {
        clearInterval(heartbeat);
        if (socket === ws) socket = null;
        done(event.code);
      };
    });
  }

  const stop = async () => {
    await Promise.all(
      [...sessions.values()].map((opening) =>
        opening.then((session) => session.close()).catch(() => {}),
      ),
    );
    process.exit(0);
  };
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());

  log(
    `vektor node "${name}" · ${connection.host} · space ${connection.spaceId} · agents ${[...adapters.keys()].join(", ") || "none"}${options.shared ? " · runs jobs and agents for the whole space" : ""}`,
  );
  let backoff = MIN_BACKOFF_MS;
  while (true) {
    const code = await connectOnce(() => {
      backoff = MIN_BACKOFF_MS;
      log("connected");
    });
    if (code === WS_CLOSE_UNAUTHORIZED || code === WS_CLOSE_FORBIDDEN) {
      throw new Error("The server refused this node. Run `vektor login` and try again.");
    }
    log(`disconnected (${code}); retrying in ${Math.round(backoff / 1000)}s`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
  }
}
