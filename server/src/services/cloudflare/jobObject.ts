import { DurableObject } from "cloudflare:workers";
import { posix } from "node:path";
import type { ScriptHost } from "@vektorapp/agent";
import type { InMemoryFs } from "just-bash";
import { VEKTOR_JOB_GLOBALS } from "#jobs/globals.ts";
import {
  asBuffer,
  asText,
  checkPayloadSize,
  createPortableCapabilities,
  isBytesEnvelope,
  toBytes,
} from "#jobs/runtime/portable.ts";
import type { JobRequest } from "#runners/contract.ts";
import { type Answer, attempt, unwrapAnswer } from "./answer.ts";
import { ExecEngine } from "./execEngine.ts";
import { workerFetch } from "./fetch.ts";
import { loadShell } from "./shell/index.ts";

const MAX_SLEEP_MS = 5 * 60_000;

type Functions = Record<string, (...args: unknown[]) => unknown>;

function scratchPath(path: unknown): string {
  const requested = asText(path);
  const resolved = posix.normalize(requested);
  if (!requested || posix.isAbsolute(resolved) || resolved.split("/")[0] === "..") {
    throw new Error(`scratch: "${requested}" must be a path in the scratch directory`);
  }
  return posix.join("/", resolved);
}

/** The scratch directory of one run, in memory because the object has no disk. */
function scratchFunctions(): Functions {
  let files: Promise<InMemoryFs> | undefined;
  const scratch = () => {
    files ??= loadShell().then((shell) => new shell.InMemoryFs());
    return files;
  };
  return {
    scratchRead: async (path) =>
      toBytes(await (await scratch()).readFileBuffer(scratchPath(path))),
    scratchReadText: async (path) => (await scratch()).readFile(scratchPath(path)),
    async scratchWrite(path, content) {
      const file = scratchPath(path);
      const data = asBuffer(content);
      checkPayloadSize(data.length, `scratch write to ${asText(path)}`);
      const fs = await scratch();
      await fs.mkdir(posix.dirname(file), { recursive: true });
      await fs.writeFile(file, data);
    },
    async scratchList(path) {
      const directory = asText(path) ? scratchPath(path) : "/";
      const entries = await (await scratch()).readdirWithFileTypes(directory);
      return entries.map(({ name, isDirectory }) => ({ name, directory: isDirectory }));
    },
    scratchRemove: async (path) =>
      (await scratch()).rm(scratchPath(path), { recursive: true, force: true }),
    scratchMkdir: async (path) =>
      (await scratch()).mkdir(scratchPath(path), { recursive: true }),
  };
}

function engineFunctions(engine: ExecEngine): Functions {
  const names = ["hash", "hmac", "zipRead", "zipWrite"];
  return Object.fromEntries(
    names.map((name) => [name, (...args: unknown[]) => engine.compute(name, args)]),
  );
}

function sleep(ms: unknown): Promise<void> {
  const duration = Math.min(MAX_SLEEP_MS, Math.max(0, Number(ms) || 0));
  return new Promise((resolve) => setTimeout(resolve, duration));
}

/** Runs a single script and is never addressed again, so that a crash takes nothing else along. */
export class JobObject extends DurableObject {
  readonly stopped = new AbortController();

  /** What the script cannot do here is asked of the space, its logs and at last its result included. */
  async runJob(
    { script, inputs }: Pick<JobRequest, "script" | "inputs">,
    ask: (name: string, args: unknown[]) => Promise<Answer | null>,
  ): Promise<void> {
    const { signal } = this.stopped;
    const call = async (name: string, args: unknown[]) => {
      const answer = await ask(name, args);
      if (!answer) throw new Error("This run is over");
      return unwrapAnswer(answer);
    };
    const engine = await ExecEngine.open();
    const local: Functions = {
      ...engineFunctions(engine),
      ...scratchFunctions(),
      ...(createPortableCapabilities(workerFetch, signal) as Functions),
      sleep,
      exec(command) {
        throw new Error(`exec: "${asText(command)}" needs a runner or a node`);
      },
    };
    const logs: Promise<unknown>[] = [];
    const answer = await attempt(() =>
      engine.run(
        { prelude: engine.jobPrelude(VEKTOR_JOB_GLOBALS), code: script, input: inputs },
        {
          call: async (name, args) =>
            Object.hasOwn(local, name)
              ? await local[name](...args)
              : await call(name, args),
          log: (line) => logs.push(call("log", [line])),
        },
        signal,
      ),
    );
    if (signal.aborted) return;
    await Promise.all(logs);
    await call("result", ["error" in answer ? answer : { output: answer.value }]);
  }

  /** Runs a script that has nothing but what the host answers. */
  runScript(
    script: { prelude: string; code: string; input: unknown },
    call: (name: string, args: unknown[]) => Promise<Answer>,
    log: (line: string) => void,
  ): Promise<Answer> {
    const host: ScriptHost = {
      async call(name, args) {
        const value = unwrapAnswer(
          await call(
            name,
            args.map((arg) =>
              isBytesEnvelope(arg) ? new Uint8Array(asBuffer(arg)) : arg,
            ),
          ),
        );
        return value instanceof Uint8Array ? toBytes(value) : value;
      },
      log,
    };
    return attempt(async () => {
      const engine = await ExecEngine.open();
      return engine.run(script, host, this.stopped.signal);
    });
  }

  stop(reason: string): void {
    this.stopped.abort(new Error(reason));
  }
}
