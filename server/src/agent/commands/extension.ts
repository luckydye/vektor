import { posix } from "node:path";
import type { CommandContext, ExecResult } from "just-bash";
import { apiRequest, spacePath } from "#agent/toolkit/api.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { extractManifest } from "#extensions/manifest.ts";

const USAGE =
  "usage: vektor extension install <zip-file> | vektor extension init <name>\n";

async function handleInstall(
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
): Promise<ExecResult> {
  const [fileArg] = args;
  if (!fileArg) {
    return { stdout: "", stderr: USAGE, exitCode: 2 };
  }

  const filePath = ctx.fs.resolvePath(ctx.cwd, fileArg);
  if (!(await ctx.fs.exists(filePath))) {
    return {
      stdout: "",
      stderr: `vektor extension install: ${fileArg}: No such file or directory\n`,
      exitCode: 1,
    };
  }

  const bytes = await ctx.fs.readFileBuffer(filePath);
  const zipBuffer = Buffer.from(bytes);

  try {
    extractManifest(zipBuffer);
  } catch (err) {
    return {
      stdout: "",
      stderr: `vektor extension install: invalid package: ${err instanceof Error ? err.message : String(err)}\n`,
      exitCode: 1,
    };
  }

  const form = new FormData();
  form.set(
    "file",
    new Blob([zipBuffer], { type: "application/zip" }),
    posix.basename(filePath),
  );
  const result = await apiRequest(config, spacePath(config, "/extensions"), {
    method: "POST",
    body: form,
  });

  return {
    stdout: `${JSON.stringify(result, null, 2)}\n`,
    stderr: "",
    exitCode: 0,
  };
}

async function handleInit(args: string[], ctx: CommandContext): Promise<ExecResult> {
  const [nameArg] = args;
  if (!nameArg) {
    return { stdout: "", stderr: USAGE, exitCode: 2 };
  }

  if (!/^[a-z0-9-]+$/.test(nameArg)) {
    return {
      stdout: "",
      stderr: `vektor extension init: name must be lowercase alphanumeric and hyphens only\n`,
      exitCode: 1,
    };
  }

  const dir = ctx.fs.resolvePath(ctx.cwd, nameArg);
  const distDir = posix.join(dir, "dist");

  const manifest = {
    id: nameArg,
    name: nameArg
      .split("-")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" "),
    version: "1.0.0",
    description: "",
    entries: {
      frontend: "dist/main.js",
    },
  };

  const mainJs = `export function activate(ctx) {
  ctx.actions.register('${nameArg}.hello', {
    title: 'Hello from ${manifest.name}',
    run: async () => {
      alert('Hello from ${manifest.name}!');
    },
  });
}

export function deactivate(ctx) {
  ctx.actions.unregister('${nameArg}.hello');
}
`;

  await ctx.fs.mkdir(distDir, { recursive: true });
  await ctx.fs.writeFile(
    posix.join(dir, "manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8",
  );
  await ctx.fs.writeFile(posix.join(distDir, "main.js"), mainJs, "utf8");

  return {
    stdout: `Created ${nameArg}/manifest.json\nCreated ${nameArg}/dist/main.js\n`,
    stderr: "",
    exitCode: 0,
  };
}

export async function handleExtension(
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
): Promise<ExecResult> {
  const [subcommand, ...rest] = args;

  if (subcommand === "--help") {
    return { stdout: USAGE, stderr: "", exitCode: 0 };
  }
  if (subcommand === "install") {
    return handleInstall(rest, ctx, config);
  }
  if (subcommand === "init") {
    return handleInit(rest, ctx);
  }
  return { stdout: "", stderr: USAGE, exitCode: 2 };
}
