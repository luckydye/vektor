import type { RunnerTarget } from "#runners/contract.ts";

export function targetFacts(target: RunnerTarget): string[] {
  return [
    target.agents.length ? `agents: ${target.agents.join(", ")}` : "no agents",
    target.os,
    target.workdir,
    target.maxSessions ? `up to ${target.maxSessions} sessions` : null,
    target.kind === "node" && !target.shared
      ? "jobs for its owner"
      : "jobs for the whole space",
  ].filter((fact): fact is string => !!fact);
}
