import { config, getLocalOrigin } from "#config";
import { invoke } from "#core/client.ts";
import { assertEgressAllowed } from "#jobs/runtime/capabilities.ts";
import { type NodeScreens, nodeRegistry } from "#runners/nodes/registry.ts";
import type { RunnerLink } from "#services/services.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import {
  NO_AGENTS,
  type RunnerDescription,
  type RunnerRequest,
  type RunnerTarget,
} from "./contract.ts";

export type Runner = {
  /** Ends in "/" and the name, by which a runner that comes back is the same one. */
  key: string;
  name: string;
  description: RunnerDescription;
  maxSessions?: number;
  /** The machine behind a node; HTTP runners say nothing about theirs. */
  machine?: { os: string; workdir: string; shared: boolean };
  send(request: RunnerRequest, signal?: AbortSignal): Promise<void>;
  screens?: NodeScreens;
};

export const runnerName = (key: string): string => key.slice(key.indexOf("/") + 1);

export function runnerTarget(runner: Runner): RunnerTarget {
  return {
    name: runner.name,
    kind: runner.machine ? "node" : "runner",
    agents: runner.description.agents,
    ...(runner.machine ?? {}),
    ...(runner.maxSessions === undefined ? {} : { maxSessions: runner.maxSessions }),
  };
}

export function callbackOrigin(): string {
  return config().SITE_URL?.trim() || getLocalOrigin();
}

const load = new Map<string, number>();

/** Counts the run towards the runner's load for as long as it lasts. */
export function runnerLink(spaceId: string, pick: () => Promise<Runner>): RunnerLink {
  let release = () => {};
  return {
    callbackUrl: `${callbackOrigin()}/api/v1/spaces/${spaceId}/runs`,
    async send(request, signal) {
      const runner = await pick();
      signal.throwIfAborted();
      load.set(runner.key, (load.get(runner.key) ?? 0) + 1);
      release = () => {
        const left = (load.get(runner.key) ?? 0) - 1;
        if (left > 0) load.set(runner.key, left);
        else load.delete(runner.key);
      };
      await runner.send(request as RunnerRequest, signal);
    },
    released: () => release(),
  };
}

/** Leaves the choice to the last moment, when a queued job really starts. */
export function jobRunner(
  safeFetch: SafeFetch,
  scope: { spaceId: string; userId: string | null; runner?: string },
): RunnerLink {
  return runnerLink(scope.spaceId, async () => {
    const [runner] = (await jobRunners(safeFetch, scope))
      .filter((candidate) => !scope.runner || candidate.name === scope.runner)
      .sort((a, b) => (load.get(a.key) ?? 0) - (load.get(b.key) ?? 0));
    if (!runner) {
      throw new Error(
        scope.runner
          ? `No runner or node "${scope.runner}" is available for this job.`
          : "No runner or node is available to run this job. Add a runner in the space settings, or start a node with `vektor node`.",
      );
    }
    return runner;
  });
}

function post(
  safeFetch: SafeFetch,
  runner: { url: string; secret: string },
  request: RunnerRequest,
  signal?: AbortSignal,
): Promise<Response> {
  return safeFetch(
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
  safeFetch: SafeFetch,
  runner: { name: string; url: string; secret: string },
): Promise<RunnerDescription> {
  const response = await post(safeFetch, runner, { kind: "describe" });
  if (!response.ok) return NO_AGENTS;
  const { agents } = (await response.json().catch(() => ({}))) as { agents?: unknown };
  return {
    agents: Array.isArray(agents)
      ? agents.filter((agent): agent is string => typeof agent === "string")
      : [],
  };
}

async function httpRunners(safeFetch: SafeFetch, spaceId: string): Promise<Runner[]> {
  const runners = await invoke(spaceId, "runners.listWithSecrets");
  return runners.map((runner) => ({
    key: `http:${spaceId}/${runner.name}`,
    name: runner.name,
    description: runner.description,
    async send(request, signal) {
      const response = await post(safeFetch, runner, request, signal);
      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        throw new Error(`Runner "${runner.name}" answered ${response.status}: ${detail}`);
      }
    },
  }));
}

export async function jobRunners(
  safeFetch: SafeFetch,
  scope: { spaceId: string; userId: string | null },
): Promise<Runner[]> {
  return [
    ...nodeRegistry.runners({ ...scope, shared: true }),
    ...(await httpRunners(safeFetch, scope.spaceId)),
  ];
}

/**
 * The space's machines with an agent for a bot: its HTTP runners and shared nodes, and for
 * a private bot, whose owner alone can ask it anything, also that owner's own nodes.
 */
export async function agentRunners(
  safeFetch: SafeFetch,
  scope: { spaceId: string; privateTo: string | null },
): Promise<Runner[]> {
  const runners = await jobRunners(safeFetch, {
    spaceId: scope.spaceId,
    userId: scope.privateTo,
  });
  return runners
    .map((runner) => ({
      ...runner,
      description: {
        // @deprecated Older nodes without an agent of their own offer the server's as "vektor".
        agents: runner.description.agents.filter((agent) => agent !== "vektor"),
      },
    }))
    .filter((runner) => runner.description.agents.length > 0);
}
