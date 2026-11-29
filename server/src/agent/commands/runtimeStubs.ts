import { defineCommand } from "just-bash";

/**
 * Stubs for runtimes the model reaches for out of habit (node, python, …)
 * that are NOT installed in the sandbox. Instead of a cryptic
 * "command not found", they point at the javascript tool, so the agent recovers
 * in a single step.
 */
function unavailableRuntime(name: string, hint: string) {
  return defineCommand(name, async () => ({
    stdout: "",
    stderr: `${name} is not installed in this sandbox. ${hint}\n`,
    exitCode: 127,
  }));
}

const HINT =
  "Use the javascript tool for JavaScript (it can read/write these files and call vektor); jq, awk and sed still work for simple pipelines.";

export const runtimeStubCommands = [
  unavailableRuntime("node", HINT),
  unavailableRuntime("nodejs", HINT),
  unavailableRuntime("npm", HINT),
  unavailableRuntime("npx", HINT),
  unavailableRuntime("bun", HINT),
  unavailableRuntime("deno", HINT),
  unavailableRuntime("ts-node", HINT),
  unavailableRuntime("python", HINT),
  unavailableRuntime("python3", HINT),
];
