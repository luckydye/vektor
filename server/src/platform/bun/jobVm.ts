import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  asBuffer,
  asRecord,
  checkPayloadSize,
  MAX_PAYLOAD_BYTES,
  toBytes,
} from "#jobs/runtime/portable.ts";
import { PRELUDE } from "#jobs/runtime/prelude.ts";
import type { CapabilityTable } from "#jobs/runtime/types.ts";
import type { JobVm } from "#platform/platform.ts";
import { runScriptVm } from "./vm.ts";

export const JOB_EXEC_ALLOWLIST: ReadonlySet<string> = new Set([
  "htmlq",
  "pandoc",
  "rsvg-convert",
]);

const EXEC_TIMEOUT_MS = 5 * 60 * 1000;

function isInside(root: string, resolved: string): boolean {
  const rel = relative(root, resolved);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

class Scratch {
  root: string | null = null;

  async dir(): Promise<string> {
    this.root ??= await mkdtemp(join(tmpdir(), "vektor-job-"));
    return this.root;
  }

  async resolve(rawPath: unknown): Promise<string> {
    const root = await this.dir();
    const requested = String(rawPath ?? "");
    if (!requested || isAbsolute(requested)) {
      throw new Error(`scratch: "${requested}" must be a relative path`);
    }
    const resolved = normalize(join(root, requested));
    if (!isInside(root, resolved)) {
      throw new Error(`scratch: "${requested}" escapes the scratch directory`);
    }
    return resolved;
  }

  async assertArgAllowed(cwd: string, arg: string): Promise<void> {
    const root = await this.dir();
    const flag = /^-{1,2}[^=]*=/.exec(arg);
    const candidates = flag
      ? arg.slice(flag[0].length).split(":")
      : [arg.replace(/^@/, "")];

    for (const candidate of candidates) {
      if (!candidate) continue;
      if (candidate.includes("/") && URL.canParse(candidate)) {
        throw new Error(`exec: argument "${arg}" names a URL, not a scratch path`);
      }
      if (isAbsolute(candidate) || !isInside(root, normalize(join(cwd, candidate)))) {
        throw new Error(`exec: argument "${arg}" points outside the scratch directory`);
      }
    }
  }

  async destroy(): Promise<void> {
    if (!this.root) return;
    const root = this.root;
    this.root = null;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

function scratchCapabilities(
  scratch: Scratch,
  execAllowlist: ReadonlySet<string>,
  signal?: AbortSignal,
): CapabilityTable {
  return {
    scratchRead: (async (path: unknown) => {
      const file = await scratch.resolve(path);
      const info = await stat(file);
      checkPayloadSize(info.size, `scratch file ${String(path)}`);
      return toBytes(await readFile(file));
    }) as never,

    scratchReadText: (async (path: unknown) =>
      (await readFile(await scratch.resolve(path))).toString("utf8")) as never,

    scratchWrite: (async (path: unknown, content: unknown) => {
      const file = await scratch.resolve(path);
      const data = asBuffer(content);
      checkPayloadSize(data.byteLength, `scratch write to ${String(path)}`);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, data);
      return null;
    }) as never,

    scratchList: (async (dir: unknown) => {
      const target = dir ? await scratch.resolve(dir) : await scratch.dir();
      const entries = await readdir(target, { withFileTypes: true });
      return entries.map((entry) => ({
        name: entry.name,
        directory: entry.isDirectory(),
      }));
    }) as never,

    scratchRemove: (async (path: unknown) => {
      await rm(await scratch.resolve(path), { recursive: true, force: true });
      return null;
    }) as never,

    scratchMkdir: (async (path: unknown) => {
      await mkdir(await scratch.resolve(path), { recursive: true });
      return null;
    }) as never,

    exec: (async (rawCommand: unknown, rawArgs: unknown, rawOptions: unknown) => {
      const command = String(rawCommand ?? "");
      if (!execAllowlist.has(command)) {
        throw new Error(`exec: "${command}" is not an allowed tool`);
      }
      const args = (Array.isArray(rawArgs) ? rawArgs : []).map(String);
      const options = asRecord(rawOptions);
      const cwd = options.cwd ? await scratch.resolve(options.cwd) : await scratch.dir();
      for (const arg of args) await scratch.assertArgAllowed(cwd, arg);

      return await new Promise((resolve, reject) => {
        const child = execFile(
          command,
          args,
          {
            cwd,
            timeout: EXEC_TIMEOUT_MS,
            maxBuffer: MAX_PAYLOAD_BYTES,
            encoding: "buffer",
            signal,
            env: { PATH: process.env.PATH ?? "", HOME: cwd, LANG: "C.UTF-8" },
          },
          (error, stdout, stderr) => {
            const text = stderr.toString("utf8");
            if (error) {
              reject(new Error(`${command} failed: ${text || error.message}`));
              return;
            }
            resolve({ stdout: toBytes(stdout), stderr: text });
          },
        );
        if (options.stdin !== undefined && options.stdin !== null) {
          child.stdin?.end(asBuffer(options.stdin));
        }
      });
    }) as never,
  };
}

export function createBoaJobVm(options: { execAllowlist: ReadonlySet<string> }): JobVm {
  return {
    run({ script, inputs, capabilities, onLog, timeoutMs, signal }) {
      return runScriptVm({
        prelude: PRELUDE,
        script,
        inputs,
        capabilities,
        onLog,
        timeoutMs,
        signal,
      });
    },

    hostCapabilities(signal) {
      const scratch = new Scratch();
      return {
        table: scratchCapabilities(scratch, options.execAllowlist, signal),
        dispose: () => scratch.destroy(),
      };
    },
  };
}
