import { posix } from "node:path";
import type { CommandContext, ExecResult, IFileSystem } from "just-bash";
import { commitFiles, type VektorMcpConfig } from "#agent/tools.ts";

const USAGE =
  "usage: vektor commit <repository-id> <path...> -m <message> [-b branch] [--replace]\n" +
  "  A directory commits its contents at the repository root; a file commits under its name.\n" +
  "  --replace makes these paths the whole tree, deleting every other file.\n";

/** Every file under `path`, keyed by where it lands in the repository. */
async function collect(
  fs: IFileSystem,
  path: string,
  target: string,
  files: Map<string, string>,
): Promise<void> {
  if (!(await fs.stat(path)).isDirectory) {
    files.set(target, path);
    return;
  }
  for (const entry of await fs.readdir(path)) {
    await collect(
      fs,
      fs.resolvePath(path, entry),
      target ? posix.join(target, entry) : entry,
      files,
    );
  }
}

export async function handleCommit(
  args: string[],
  ctx: CommandContext,
  config: VektorMcpConfig,
): Promise<ExecResult> {
  if (args[0] === "--help") return { stdout: USAGE, stderr: "", exitCode: 0 };

  let message: string | undefined;
  let branch: string | undefined;
  let replace = false;
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-m") message = args[++index];
    else if (arg === "-b") branch = args[++index];
    else if (arg === "--replace") replace = true;
    else positional.push(arg);
  }
  const [documentId, ...paths] = positional;
  if (!documentId || paths.length === 0 || !message) {
    return { stdout: "", stderr: USAGE, exitCode: 2 };
  }

  const sources = new Map<string, string>();
  for (const arg of paths) {
    const path = ctx.fs.resolvePath(ctx.cwd, arg);
    if (!(await ctx.fs.exists(path))) {
      return {
        stdout: "",
        stderr: `vektor commit: ${arg}: No such file or directory\n`,
        exitCode: 1,
      };
    }
    const isDirectory = (await ctx.fs.stat(path)).isDirectory;
    await collect(ctx.fs, path, isDirectory ? "" : posix.basename(path), sources);
  }

  const files = await Promise.all(
    [...sources].map(async ([target, source]) => ({
      path: target,
      base64: Buffer.from(await ctx.fs.readFileBuffer(source)).toString("base64"),
    })),
  );
  try {
    const result = await commitFiles(config, {
      documentId,
      message,
      branch,
      replace,
      files,
    });
    return { stdout: `${JSON.stringify(result)}\n`, stderr: "", exitCode: 0 };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { stdout: "", stderr: `vektor commit: ${text}\n`, exitCode: 1 };
  }
}
