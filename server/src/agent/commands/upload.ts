import { posix } from "node:path";
import type { CommandContext, ExecResult } from "just-bash";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";

const USAGE = "usage: vektor upload <file> [-t content-type] [-d document-id]\n";

export async function handleUpload(
  args: string[],
  ctx: CommandContext,
  config: ToolConfig,
): Promise<ExecResult> {
  if (args[0] === "--help") {
    return { stdout: USAGE, stderr: "", exitCode: 0 };
  }

  let contentType: string | undefined;
  let documentId: string | undefined;
  let fileArg: string | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-t") {
      contentType = args[++index];
      continue;
    }
    if (arg === "-d") {
      documentId = args[++index];
      continue;
    }
    fileArg = arg;
  }

  if (!fileArg) {
    return { stdout: "", stderr: USAGE, exitCode: 2 };
  }

  const filePath = ctx.fs.resolvePath(ctx.cwd, fileArg);
  if (!(await ctx.fs.exists(filePath))) {
    return {
      stdout: "",
      stderr: `vektor upload: ${fileArg}: No such file or directory\n`,
      exitCode: 1,
    };
  }

  const bytes = await ctx.fs.readFileBuffer(filePath);
  const filename = posix.basename(filePath);

  const result = await uploadFile(config, {
    filename,
    bytes: Buffer.from(bytes),
    contentType,
    documentId,
  });

  return {
    stdout: `${JSON.stringify(result, null, 2)}\n`,
    stderr: "",
    exitCode: 0,
  };
}
