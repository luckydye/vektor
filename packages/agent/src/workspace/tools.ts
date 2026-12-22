import type { AgentTool } from "#agent-lib/tools.ts";

/** `notes` tells the model about the host's own commands. */
export function bashTool(notes = ""): AgentTool {
  return {
    name: "bash",
    description: [
      "Run a command in a sandboxed bash with an in-memory filesystem and network access.",
      "It has no node, python or PDF utilities.",
      "Besides the usual utilities it has curl, jq, zip/unzip/zipinfo and html-to-markdown.",
      notes,
      "Output past about 6000 characters is cut in the middle.",
    ]
      .filter(Boolean)
      .join(" "),
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
    async run({ command }, { workspace, signal }) {
      if (typeof command !== "string" || !command.trim()) {
        throw new Error('bash requires a non-empty "command".');
      }
      const { stdout, stderr, exitCode } = await workspace.bash.exec(command, { signal });
      const output = [stdout.trim(), stderr.trim() && `stderr: ${stderr.trim()}`]
        .filter(Boolean)
        .join("\n");
      if (exitCode !== 0) {
        throw new Error(
          output ||
            `Command failed with exit code ${exitCode}. Command may have redirected stderr or command may not exist.`,
        );
      }
      return output || "(no output)";
    },
  };
}

/** `notes` tells the model about the functions in `WorkspaceOptions.javascript`. */
export function javascriptTool(notes = ""): AgentTool {
  return {
    name: "javascript",
    description: [
      "Run JavaScript in a sandbox to transform data or script tool calls. Top-level await works;",
      "`return` a value to get it back as the result. Globals: `input` (the optional input value),",
      "`fetch` makes safe HTTP requests and returns `text()`, `json()`, `bytes()` or `arrayBuffer()`,",
      "and the bash workspace is available through `readFile`/`writeFile` (UTF-8 text),",
      "`readBytes`/`writeBytes` (binary `Uint8Array`), `listFiles`, `exists` and `fileInfo`, plus",
      "`zlib.inflate` for zlib-wrapped bytes.",
      notes,
      "Check `fileInfo` before reading a large file. All helpers are async, so await them. Large return",
      "values are summarized instead of being put in context; write full results to a file. The VM is",
      "reused for this chat to avoid cold starts, but calls are isolated: `globalThis` is read-only and",
      "local state does not carry over. Pass data with `input` or files. No imports, require, node or bun",
      "built-ins. Use this instead of shell pipelines for any JSON, binary or HTTP data work beyond a",
      "one-line `jq` filter.",
    ]
      .filter(Boolean)
      .join(" "),
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "JavaScript source. Use `await` and `return`; write files with `writeFile` when the result is large.",
        },
        input: {
          type: ["object", "array", "string", "number", "boolean", "null"],
          description: "Optional JSON value available as `input` in the script.",
        },
      },
      required: ["code"],
    },
    async run({ code, input }, { workspace, signal }) {
      if (typeof code !== "string" || !code.trim()) {
        throw new Error('javascript requires a non-empty "code".');
      }
      if (!workspace.javascript) throw new Error("This workspace has no script VM.");
      return await workspace.javascript.eval(code, input, signal);
    },
  };
}
