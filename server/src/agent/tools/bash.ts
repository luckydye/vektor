import { posix } from "node:path";
import { bashTool, isToolImage } from "@vektorapp/agent";
import { htmlTableToCsv } from "@vektorapp/spreadsheet/table";
import {
  type Command,
  type CommandContext,
  decodeBytesToUtf8,
  defineCommand,
  type ExecResult,
} from "just-bash";
import type { AgentHost, IntegrationAgentCommand } from "#agent/agent.ts";
import { apiRequest, spacePath } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";
import { toolWorkspace } from "#agent/toolkit/workspace.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { extractManifest } from "#extensions/manifest.ts";

export const bash = bashTool(
  "It also has vektor (every Vektor tool, plus upload, commit and extension subcommands), " +
    "html-to-csv, and the connected integrations' commands.",
);

/** The commands Vektor adds to the shell. They read `configRef` on every call, as it outlives a turn. */
export function bashCommands(
  configRef: { current: ToolConfig },
  options: {
    host: AgentHost;
    userId: string | null;
    integrationCommands: IntegrationAgentCommand[];
  },
): Command[] {
  const { host, userId, integrationCommands } = options;
  const { spaceId } = configRef.current;
  return [
    defineCommand("vektor", (args, ctx) => vektor(args, ctx, configRef.current)),
    ...["html-to-csv", "html-table-to-csv"].map((name) =>
      defineCommand(name, (args, ctx) => htmlToCsv(name, args, ctx)),
    ),
    ...integrationCommands.map((command) =>
      defineCommand(command.name, (args) =>
        host.runIntegrationCommand({ command, spaceId, userId, args }),
      ),
    ),
  ];
}

const printed = (stdout: string): ExecResult => ({ stdout, stderr: "", exitCode: 0 });

const failed = (stderr: string, exitCode = 1): ExecResult => ({
  stdout: "",
  stderr,
  exitCode,
});

const VEKTOR_USAGE = `usage: vektor <tool> [json-arguments]   (arguments are read from stdin when omitted)
       vektor <tool> --help             (the tool's argument schema)
       vektor upload <file> [-t content-type] [-d document-id]
       vektor commit <repository-id> <path...> -m <message> [-b branch] [--replace]
       vektor extension install <zip-file>
       vektor extension init <name>
`;

type Subcommand = (
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
) => Promise<ExecResult>;

const SUBCOMMANDS: Record<string, { usage: string; run: Subcommand }> = {
  upload: {
    usage: "usage: vektor upload <file> [-t content-type] [-d document-id]\n",
    run: upload,
  },
  commit: {
    usage:
      "usage: vektor commit <repository-id> <path...> -m <message> [-b branch] [--replace]\n" +
      "  A directory commits its contents at the repository root; a file commits under its name.\n" +
      "  --replace makes these paths the whole tree, deleting every other file.\n",
    run: commit,
  },
  extension: {
    usage: "usage: vektor extension install <zip-file> | vektor extension init <name>\n",
    run: extension,
  },
};

/** The arguments make no sense; the command's usage is printed. */
class UsageError extends Error {}

async function vektor(
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
): Promise<ExecResult> {
  const [name, ...rest] = args;
  const tools = listTools(config);
  if (!name || name === "--help") {
    const list = tools.map((tool) => `  ${tool.name}  ${tool.description}\n`).join("");
    return { ...printed(`${VEKTOR_USAGE}\n${list}`), exitCode: name ? 0 : 2 };
  }

  const subcommand = Object.hasOwn(SUBCOMMANDS, name) ? SUBCOMMANDS[name] : undefined;
  const tool = tools.find((candidate) => candidate.name === name);
  try {
    if (subcommand) {
      if (rest[0] === "--help") return printed(subcommand.usage);
      return await subcommand.run(rest, ctx, config);
    }
    if (!tool) return failed(`vektor: unknown tool "${name}"\n${VEKTOR_USAGE}`, 2);
    if (rest[0] === "--help") {
      return printed(
        `${tool.description}\n${JSON.stringify(tool.inputSchema, null, 2)}\n`,
      );
    }
    const result = await callTool(
      config,
      name,
      JSON.parse((rest[0] ?? ctx.stdin).trim() || "{}"),
      toolWorkspace(ctx.fs, () => ctx.cwd),
    );
    return printed(
      `${JSON.stringify(
        isToolImage(result)
          ? { description: result.description, key: result.key }
          : result,
      )}\n`,
    );
  } catch (error) {
    if (subcommand && error instanceof UsageError) return failed(subcommand.usage, 2);
    const message = error instanceof Error ? error.message : String(error);
    return failed(`vektor ${name}: ${message}\n`);
  }
}

async function existingPath(ctx: CommandContext, arg: string): Promise<string> {
  const path = ctx.fs.resolvePath(ctx.cwd, arg);
  if (!(await ctx.fs.exists(path))) throw new Error(`${arg}: No such file or directory`);
  return path;
}

async function upload(args: string[], ctx: CommandContext, config: ToolConfig) {
  let contentType: string | undefined;
  let documentId: string | undefined;
  let file: string | undefined;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-t") contentType = args[++index];
    else if (args[index] === "-d") documentId = args[++index];
    else file = args[index];
  }
  if (!file) throw new UsageError();

  const path = await existingPath(ctx, file);
  const uploaded = await uploadFile(config, {
    filename: posix.basename(path),
    bytes: Buffer.from(await ctx.fs.readFileBuffer(path)),
    contentType,
    documentId,
  });
  return printed(`${JSON.stringify(uploaded, null, 2)}\n`);
}

async function commit(args: string[], ctx: CommandContext, config: ToolConfig) {
  let message: string | undefined;
  let branch: string | undefined;
  let replace = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-m") message = args[++index];
    else if (args[index] === "-b") branch = args[++index];
    else if (args[index] === "--replace") replace = true;
    else positional.push(args[index]);
  }
  const [documentId, ...paths] = positional;
  if (!documentId || paths.length === 0 || !message) throw new UsageError();

  const files = new Map<string, string>();
  for (const arg of paths) {
    const path = await existingPath(ctx, arg);
    const { isDirectory } = await ctx.fs.stat(path);
    await collectFiles(ctx, path, isDirectory ? "" : posix.basename(path), files);
  }
  const result = await callTool(config, "commit_files", {
    documentId,
    message,
    branch,
    replace,
    files: await Promise.all(
      [...files].map(async ([path, source]) => ({
        path,
        base64: Buffer.from(await ctx.fs.readFileBuffer(source)).toString("base64"),
      })),
    ),
  });
  return printed(`${JSON.stringify(result)}\n`);
}

/** Fills `files` with where each file under `path` goes in the repository, and where it is now. */
async function collectFiles(
  ctx: CommandContext,
  path: string,
  target: string,
  files: Map<string, string>,
): Promise<void> {
  if (!(await ctx.fs.stat(path)).isDirectory) {
    files.set(target, path);
    return;
  }
  for (const entry of await ctx.fs.readdir(path)) {
    await collectFiles(
      ctx,
      ctx.fs.resolvePath(path, entry),
      posix.join(target, entry),
      files,
    );
  }
}

async function extension(args: string[], ctx: CommandContext, config: ToolConfig) {
  const [subcommand, target] = args;
  if (!target) throw new UsageError();
  if (subcommand === "install") return await installExtension(target, ctx, config);
  if (subcommand === "init") return await initExtension(target, ctx);
  throw new UsageError();
}

async function installExtension(file: string, ctx: CommandContext, config: ToolConfig) {
  const path = await existingPath(ctx, file);
  const zip = Buffer.from(await ctx.fs.readFileBuffer(path));
  extractManifest(zip);

  const form = new FormData();
  form.set("file", new Blob([zip], { type: "application/zip" }), posix.basename(path));
  const installed = await apiRequest(config, spacePath(config, "/extensions"), {
    method: "POST",
    body: form,
  });
  return printed(`${JSON.stringify(installed, null, 2)}\n`);
}

async function initExtension(id: string, ctx: CommandContext) {
  if (!/^[a-z0-9-]+$/.test(id)) {
    throw new Error("name must be lowercase alphanumeric and hyphens only");
  }
  const name = id
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
  const manifest = {
    id,
    name,
    version: "1.0.0",
    description: "",
    entries: { frontend: "dist/main.js" },
  };
  const script = `export function activate(ctx) {
  ctx.actions.register('${id}.hello', {
    title: 'Hello from ${name}',
    run: async () => {
      alert('Hello from ${name}!');
    },
  });
}

export function deactivate(ctx) {
  ctx.actions.unregister('${id}.hello');
}
`;
  const directory = ctx.fs.resolvePath(ctx.cwd, id);
  await ctx.fs.mkdir(posix.join(directory, "dist"), { recursive: true });
  await ctx.fs.writeFile(
    posix.join(directory, "manifest.json"),
    JSON.stringify(manifest, null, 2),
  );
  await ctx.fs.writeFile(posix.join(directory, "dist/main.js"), script);
  return printed(`Created ${id}/manifest.json\nCreated ${id}/dist/main.js\n`);
}

async function htmlToCsv(name: string, args: string[], ctx: CommandContext) {
  let input: string | undefined;
  let output: string | undefined;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "-o" || args[index] === "--output") output = args[++index];
    else input ??= args[index];
  }
  const html = input
    ? await ctx.fs.readFile(ctx.fs.resolvePath(ctx.cwd, input))
    : decodeBytesToUtf8(ctx.stdin);
  const csv = htmlTableToCsv(html, { collapseWhitespace: true });
  if (csv === null) return failed(`${name}: no <table> found in input\n`);
  if (!output) return printed(`${csv}\n`);
  await ctx.fs.writeFile(ctx.fs.resolvePath(ctx.cwd, output), csv);
  return printed("");
}
