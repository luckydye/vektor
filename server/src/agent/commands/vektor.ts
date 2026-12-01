import { defineCommand } from "just-bash";
import { callTool, isToolImage, listTools, type VektorMcpConfig } from "#agent/tools.ts";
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

/** The structured Vektor tools, callable from scripts: the same registry, no second implementation. */
export function vektorCommand(mcpConfigRef: { current: VektorMcpConfig }) {
  return defineCommand("vektor", async (args, ctx) => {
    const [name, ...rest] = args;

    if (name === "upload") {
      return handleUpload(rest, ctx, mcpConfigRef.current);
    }
    if (name === "commit") {
      return handleCommit(rest, ctx, mcpConfigRef.current);
    }
    if (name === "extension") {
      return handleExtension(rest, ctx, mcpConfigRef.current);
    }

    if (!name || name === "--help") {
      const tools = await listTools(mcpConfigRef.current);
      const list = tools.map((tool) => `  ${tool.name}  ${tool.description}\n`).join("");
      return { stdout: `${usage}\n${list}`, stderr: "", exitCode: name ? 0 : 2 };
    }

    const tools = await listTools(mcpConfigRef.current);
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
      const result = await callTool(mcpConfigRef.current, name, JSON.parse(json));
      // The shell cannot show an image; it stays an upload the agent can share.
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
