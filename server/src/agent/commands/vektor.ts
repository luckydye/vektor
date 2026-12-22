import { isToolImage } from "@vektorapp/agent";
import { defineCommand } from "just-bash";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { toolWorkspace } from "#agent/toolkit/workspace.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { handleCommit } from "./commit.ts";
import { handleExtension } from "./extension.ts";
import { handleUpload } from "./upload.ts";

const usage =
  "usage: vektor <tool> [json-arguments]   (arguments are read from stdin when omitted)\n" +
  "       vektor <tool> --help             (the tool's argument schema)\n" +
  "       vektor upload <file> [-t content-type] [-d document-id]\n" +
  "       vektor commit <repository-id> <path...> -m <message> [-b branch] [--replace]\n" +
  "       vektor extension install <zip-file>\n" +
  "       vektor extension init <name>\n";

export function vektorCommand(configRef: { current: ToolConfig }) {
  return defineCommand("vektor", async (args, ctx) => {
    const [name, ...rest] = args;

    if (name === "upload") {
      return handleUpload(rest, ctx, configRef.current);
    }
    if (name === "commit") {
      return handleCommit(rest, ctx, configRef.current);
    }
    if (name === "extension") {
      return handleExtension(rest, ctx, configRef.current);
    }

    if (!name || name === "--help") {
      const tools = listTools(configRef.current);
      const list = tools.map((tool) => `  ${tool.name}  ${tool.description}\n`).join("");
      return { stdout: `${usage}\n${list}`, stderr: "", exitCode: name ? 0 : 2 };
    }

    const tools = listTools(configRef.current);
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) {
      return {
        stdout: "",
        stderr: `vektor: unknown tool "${name}"\n${usage}`,
        exitCode: 2,
      };
    }

    const rawArguments = rest[0];
    if (rawArguments === "--help") {
      return {
        stdout: `${tool.description}\n${JSON.stringify(tool.inputSchema, null, 2)}\n`,
        stderr: "",
        exitCode: 0,
      };
    }

    const json = (rawArguments ?? ctx.stdin).trim() || "{}";
    try {
      const result = await callTool(
        configRef.current,
        name,
        JSON.parse(json),
        toolWorkspace(ctx.fs, () => ctx.cwd),
      );
      const printed = isToolImage(result)
        ? { description: result.description, key: result.key }
        : result;
      return { stdout: `${JSON.stringify(printed)}\n`, stderr: "", exitCode: 0 };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { stdout: "", stderr: `vektor ${name}: ${message}\n`, exitCode: 1 };
    }
  });
}
