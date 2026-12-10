import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { canAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { type NodeScreens, nodeRegistry } from "#agent/nodes/registry.ts";
import { config, getLocalOrigin } from "#config";

import { listSpaceRunnersWithSecrets } from "#db/space/runners.ts";
import { assertEgressAllowed } from "#jobs/runtime/capabilities.ts";
import type { Platform } from "#platform/platform.ts";
import {
  NO_AGENTS,
  type RunnerDescription,
  type RunnerHost,
  type RunnerRequest,
  type RunnerTarget,
} from "./contract.ts";

export type Runner = {
  key: string;
  name: string;
  description: RunnerDescription;
  maxSessions?: number;
  /** The machine behind a node; HTTP runners say nothing about theirs. */
  machine?: { os: string; workdir: string; shared: boolean };
  send(request: RunnerRequest, signal?: AbortSignal): Promise<void>;
  screens?: NodeScreens;
};

export function runnerTarget(runner: Runner): RunnerTarget {
  return {
    name: runner.name,
    kind: runner.machine ? "node" : "runner",
    agents: runner.description.agents,
    ...(runner.machine ?? {}),
    ...(runner.maxSessions === undefined ? {} : { maxSessions: runner.maxSessions }),
  };
}

type LiveRun = {
  token: string;
  runner: string;
  touch(): void;
  finish(result: object): void;
  handle(name: string, args: unknown[]): unknown;
};

const runs = new Map<string, LiveRun>();

export function callbackOrigin(): string {
  return config().SITE_URL?.trim() || getLocalOrigin();
}

export function runsOn(runner: Runner): number {
  let count = 0;
  for (const run of runs.values()) if (run.runner === runner.key) count++;
  return count;
}

export function startRun(
  runner: Runner,
  options: {
    request(runId: string, host: RunnerHost): RunnerRequest;
    handle(name: string, args: unknown[]): unknown;
    timeoutMs: number;
  },
): { result: Promise<object>; touch(): void; cancel(): void } {
  const runId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  const controller = new AbortController();
  const finished = Promise.withResolvers<object>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    if (!runs.has(runId)) return;
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new Error(`timed out after ${options.timeoutMs}ms`)),
      options.timeoutMs,
    );
  };
  controller.signal.addEventListener(
    "abort",
    () => finished.reject(controller.signal.reason),
    { once: true },
  );
  runs.set(runId, {
    token,
    runner: runner.key,
    touch,
    finish: finished.resolve,
    handle: options.handle,
  });
  touch();

  const host = { url: `${callbackOrigin()}/api/v1/runs/${runId}/call`, token };
  runner.send(options.request(runId, host), controller.signal).catch(finished.reject);

  const result = finished.promise.finally(() => {
    runs.delete(runId);
    clearTimeout(timer);
  });
  return { result, touch, cancel: () => controller.abort(new Error("cancelled")) };
}

export async function answerRunnerCall(
  runId: string,
  token: string,
  name: string,
  args: unknown[],
): Promise<{ value: unknown } | { error: string } | null> {
  const run = runs.get(runId);
  if (!run) return null;
  const expected = Buffer.from(run.token);
  const given = Buffer.from(token);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  run.touch();
  if (name === "touch") return { value: null };
  if (name === "result") {
    const result = args[0];
    if (typeof result !== "object" || result === null) {
      return { error: "result takes an object" };
    }
    run.finish(result);
    return { value: null };
  }
  try {
    return { value: (await run.handle(name, args)) ?? null };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    run.touch();
  }
}

function post(
  platform: Platform,
  runner: { url: string; secret: string },
  request: RunnerRequest,
  signal?: AbortSignal,
): Promise<Response> {
  return platform.fetch(
    runner.url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runner.secret}`,
      },
      body: JSON.stringify(request),
      signal,
    },
    assertEgressAllowed,
  );
}

export async function describeRunner(
  platform: Platform,
  runner: { name: string; url: string; secret: string },
): Promise<RunnerDescription> {
  const response = await post(platform, runner, { kind: "describe" });
  if (!response.ok) return NO_AGENTS;
  const { agents } = (await response.json().catch(() => ({}))) as { agents?: unknown };
  return {
    agents: Array.isArray(agents)
      ? agents.filter((agent): agent is string => typeof agent === "string")
      : [],
  };
}

async function httpRunners(platform: Platform, spaceId: string): Promise<Runner[]> {
  const runners = await listSpaceRunnersWithSecrets({
    platform,
    spaceId,
  });
  return runners.map((runner) => ({
    key: `http:${spaceId}:${runner.id}`,
    name: runner.name,
    description: runner.description,
    async send(request, signal) {
      const response = await post(platform, runner, request, signal);
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`Runner "${runner.name}" answered ${response.status}: ${detail}`);
      }
    },
  }));
}

export async function jobRunners(
  platform: Platform,
  scope: { spaceId: string; userId: string | null },
): Promise<Runner[]> {
  return [
    ...nodeRegistry.runners({ ...scope, shared: true }),
    ...(await httpRunners(platform, scope.spaceId)),
  ];
}

export async function agentRunners(
  platform: Platform,
  scope: { spaceId: string; userId: string },
): Promise<Runner[]> {
  const owner = await canAccess(
    platform,
    scope.spaceId,
    { type: ResourceType.SPACE, id: scope.spaceId },
    scope.userId,
    Permission.OWNER,
  );
  return [
    ...nodeRegistry.runners({ ...scope, shared: false }),
    ...(owner ? await httpRunners(platform, scope.spaceId) : []),
  ].filter((runner) => runner.description.agents.length > 0);
}
