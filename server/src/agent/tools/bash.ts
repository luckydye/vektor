import { posix } from "node:path";
import { bashTool, isToolImage } from "@vektorapp/agent";
import { htmlTableToCsv } from "@vektorapp/spreadsheet/table";
import type { Command, CommandContext, ExecResult } from "just-bash";
import type { AgentHost, IntegrationAgentCommand } from "#agent/agent.ts";
import { apiRequest, apiResponse, spacePath } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";
import { toolWorkspace } from "#agent/toolkit/workspace.ts";
import { callTool, listTools } from "#agent/tools/index.ts";
import { extractManifest } from "#extensions/manifest.ts";
import { MAX_PACKAGE_BYTES } from "#extensions/packageCache.ts";
import { createZipBuffer, unzipSync } from "#utils/zip.ts";

export const bash = bashTool(
  "It also has vektor (every Vektor tool, plus upload, commit and extension subcommands), " +
    "html-to-csv, and the connected integrations' commands.",
);

/** The commands Vektor adds to the shell. They read `configRef` on every call, as it outlives a turn. */
export function bashCommands(
  configRef: { current: ToolConfig },
  options: {
    host: Pick<AgentHost, "runIntegrationCommand">;
    userId: string | null;
    integrationCommands: IntegrationAgentCommand[];
  },
): Command[] {
  const { host, userId, integrationCommands } = options;
  const { spaceId } = configRef.current;
  const command = (name: string, execute: Command["execute"]): Command => ({
    name,
    trusted: true,
    execute,
  });
  return [
    command("vektor", (args, ctx) => vektor(args, ctx, configRef.current)),
    ...["html-to-csv", "html-table-to-csv"].map((name) =>
      command(name, (args, ctx) => htmlToCsv(name, args, ctx)),
    ),
    ...integrationCommands.map((integrationCommand) =>
      command(integrationCommand.name, (args) =>
        host.runIntegrationCommand({
          command: integrationCommand,
          spaceId,
          userId,
          jobToken: configRef.current.jobToken,
          args,
        }),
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
       vektor extension init <id>       (a new sandboxed app in ./<id>)
       vektor extension pull <id> [--draft]   (the source of an installed one, or of its draft)
       vektor extension draft <directory>     (saves an app for review)
       vektor extension install <zip-file>    (installs without a review)
`;

type Subcommand = (
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
) => Promise<ExecResult>;

const SUBCOMMANDS: Record<
  string,
  { usage: string; requiredTool: string; run: Subcommand }
> = {
  upload: {
    usage: "usage: vektor upload <file> [-t content-type] [-d document-id]\n",
    requiredTool: "upload_artifact",
    run: upload,
  },
  commit: {
    usage:
      "usage: vektor commit <repository-id> <path...> -m <message> [-b branch] [--replace]\n" +
      "  A directory commits its contents at the repository root; a file commits under its name.\n" +
      "  --replace makes these paths the whole tree, deleting every other file.\n",
    requiredTool: "commit_files",
    run: commit,
  },
  extension: {
    usage:
      "usage: vektor extension init <id> | pull <id> [--draft] | draft <directory> | install <zip-file>\n",
    requiredTool: "extension",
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
      if (config.allowedTools && !config.allowedTools.includes(subcommand.requiredTool)) {
        return failed(`vektor: "${name}" is not allowed in this turn\n`, 2);
      }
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
    referenceId: documentId,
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
  const [subcommand, target, option] = args;
  if (!target || (option && !(subcommand === "pull" && option === "--draft"))) {
    throw new UsageError();
  }
  if (subcommand === "init") return await initExtension(target, ctx);
  if (subcommand === "pull") {
    return await pullExtension(target, option === "--draft", ctx, config);
  }
  if (subcommand === "draft") return await draftExtension(target, ctx, config);
  if (subcommand === "install") return await installExtension(target, ctx, config);
  throw new UsageError();
}

/** Unpacks an extension's package, which is also its source, into a new directory. */
async function pullExtension(
  id: string,
  draft: boolean,
  ctx: CommandContext,
  config: ToolConfig,
) {
  const directory = ctx.fs.resolvePath(ctx.cwd, id);
  if (await ctx.fs.exists(directory)) throw new Error(`${id} already exists here`);

  const response = await apiResponse(
    config,
    spacePath(config, `/extensions/${encodeURIComponent(id)}/package`, {
      draft: draft ? "true" : undefined,
    }),
    { headers: { Accept: "application/zip" } },
  );
  const files = Object.entries(
    unzipSync(new Uint8Array(await response.arrayBuffer()), {
      maxTotalBytes: MAX_PACKAGE_BYTES,
    }),
  )
    .filter(([name]) => !name.endsWith("/"))
    .map(([name, data]) => ({ name, data, path: ctx.fs.resolvePath(directory, name) }));
  for (const { name, path } of files) {
    if (!path.startsWith(`${directory}/`)) {
      throw new Error(`The package holds a file outside of itself: ${name}`);
    }
  }
  for (const { path, data } of files) {
    await ctx.fs.mkdir(posix.dirname(path), { recursive: true });
    await ctx.fs.writeFile(path, data);
  }
  return printed(files.map(({ name }) => `${id}/${name}\n`).join(""));
}

async function draftExtension(
  directory: string,
  ctx: CommandContext,
  config: ToolConfig,
) {
  const sources = new Map<string, string>();
  await collectFiles(ctx, await existingPath(ctx, directory), "", sources);
  const zip = createZipBuffer(
    await Promise.all(
      [...sources].map(async ([name, path]) => ({
        name,
        data: Buffer.from(await ctx.fs.readFileBuffer(path)),
      })),
    ),
  );
  const { id } = extractManifest(zip);

  const form = new FormData();
  form.set(
    "file",
    new Blob([new Uint8Array(zip)], { type: "application/zip" }),
    `${id}.zip`,
  );
  const draft = await apiRequest(config, spacePath(config, "/extension-drafts"), {
    method: "POST",
    body: form,
  });
  return printed(`${JSON.stringify(draft, null, 2)}\n`);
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
  const files = {
    "manifest.json": `${JSON.stringify(
      {
        id,
        name,
        version: "1.0.0",
        description: "",
        entries: { app: "app/main.js" },
        permissions: ["documents:read"],
        routes: [
          {
            path: id,
            title: name,
            menuItem: { title: name },
            placements: ["standalone", "home"],
          },
        ],
      },
      null,
      2,
    )}\n`,
    "app/main.js": `import { html, view } from "vektor";

view("${id}", () => html\`<v-page heading="${name}"></v-page>\`);
`,
  };
  const directory = ctx.fs.resolvePath(ctx.cwd, id);
  if (await ctx.fs.exists(directory)) throw new Error(`${id} already exists here`);
  await ctx.fs.mkdir(posix.join(directory, "app"), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    await ctx.fs.writeFile(posix.join(directory, path), content);
  }
  return printed(
    Object.keys(files)
      .map((path) => `Created ${id}/${path}\n`)
      .join(""),
  );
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
    : Buffer.from(String(ctx.stdin), "latin1").toString("utf8");
  const csv = htmlTableToCsv(html, { collapseWhitespace: true });
  if (csv === null) return failed(`${name}: no <table> found in input\n`);
  if (!output) return printed(`${csv}\n`);
  await ctx.fs.writeFile(ctx.fs.resolvePath(ctx.cwd, output), csv);
  return printed("");
}
