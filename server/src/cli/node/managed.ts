import { homedir } from "node:os";
import { join } from "node:path";
import { openAcpSession, spawnTransport } from "@vektorapp/agent/acp/process";
import {
  environmentName,
  hasEnvironment,
  rememberEnvironment,
  touchEnvironment,
} from "./environments.ts";
import type { Adapter, ScreenSession } from "./types.ts";

export type ManagedOptions = {
  name: string;
  manager: string[];
  runArgs: string[];
  resumeArgs: string[];
  stopArgs: string[];
  persistent: boolean;
  env: Record<string, string>;
  files: Array<{ from: string; to: string }>;
  inner: string[];
  host: string;
  cwd?: string;
};

function lastLine(output: string): string | undefined {
  return output.split("\n").at(-1)?.trim();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function run(argv: string[], stdin?: string): Promise<string> {
  const proc = Bun.spawn(argv, {
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    throw new Error(
      `${argv.slice(0, 2).join(" ")} failed (${code}): ${stderr.trim() || "no output"}`,
    );
  }
  return stdout.trim();
}

export async function stopEnvironment(
  manager: string[],
  id: string,
  stopArgs: string[] = [],
): Promise<void> {
  await run([...manager, "stop", id, ...stopArgs]);
}

function openScreen(manager: string[], id: string): ScreenSession {
  const stream = Bun.spawn([...manager, "stream", id], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let input: Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined;
  let closed = false;
  const ended = (async () => {
    const [stderr, code] = await Promise.all([
      new Response(stream.stderr).text(),
      stream.exited,
    ]);
    if (code !== 0 && !closed) {
      throw new Error(
        `${manager[0]} stream failed (${code}): ${stderr.trim() || "no output"}`,
      );
    }
  })();
  return {
    media: stream.stdout,
    ended,
    input(events) {
      input ??= Bun.spawn([...manager, "input", id], {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      });
      for (const event of events) input.stdin.write(`${JSON.stringify(event)}\n`);
      void input.stdin.flush();
    },
    close() {
      closed = true;
      stream.kill();
      input?.kill();
    },
  };
}

const WRITE_FILE =
  'p=$1; case "$p" in "~/"*) p="$HOME/${p#"~/"}";; esac; umask 077; mkdir -p "$(dirname "$p")" && cat > "$p"';

const localPath = (path: string) =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;

const starting = new Set<string>();
const open = new Map<string, number>();

export function environmentInUse(name: string): boolean {
  return starting.has(name) || (open.get(name) ?? 0) > 0;
}

function retainEnvironment(name: string) {
  open.set(name, (open.get(name) ?? 0) + 1);
}

function releaseEnvironment(name: string) {
  const left = (open.get(name) ?? 0) - 1;
  if (left > 0) open.set(name, left);
  else open.delete(name);
}

export function managedAdapter(options: ManagedOptions): Adapter {
  const { manager } = options;
  const starts = new Map<string, Promise<string>>();

  function startEnvironment(name: string) {
    const create = [...manager, "run", name, ...options.runArgs];
    const previous = starts.get(name);
    starting.add(name);
    const next = (
      previous ? previous.catch(() => undefined) : Promise.resolve(undefined)
    ).then(async () => {
      let id: string | undefined;
      if (!hasEnvironment(name)) {
        id = lastLine(await run(create));
      } else {
        try {
          id = lastLine(await run([...manager, "run", name, ...options.resumeArgs]));
        } catch (resumeError) {
          try {
            id = lastLine(await run(create));
          } catch (createError) {
            throw new Error(
              `${errorMessage(createError)} (could not resume ${name}: ${errorMessage(resumeError)})`,
            );
          }
        }
      }
      if (!id) throw new Error(`${manager[0]} run printed no environment id.`);
      rememberEnvironment(name, options.name, id);
      return id;
    });
    starts.set(name, next);
    void next
      .finally(() => {
        starting.delete(name);
        if (starts.get(name) === next) starts.delete(name);
      })
      .catch(() => {});
    return next;
  }

  return {
    async open(init) {
      const name =
        options.persistent && init.environmentId
          ? environmentName(options.name, init.spaceId, init.environmentId)
          : undefined;
      const id = name
        ? await startEnvironment(name)
        : lastLine(await run([...manager, "run", ...options.runArgs]));
      if (!id) throw new Error(`${manager[0]} run printed no environment id.`);
      const stop = () => stopEnvironment(manager, id, options.stopArgs).catch(() => {});

      try {
        for (const file of options.files) {
          const source = Bun.file(localPath(file.from));
          if (!(await source.exists()))
            throw new Error(`--copy-file: ${file.from} does not exist.`);
          await run(
            [...manager, "run", id, "--", "sh", "-c", WRITE_FILE, "sh", file.to],
            await source.text(),
          );
        }
        const cwd = options.cwd ?? (await run([...manager, "run", id, "--", "pwd"]));
        const env = {
          ...options.env,
          VEKTOR_HOST: options.host,
          VEKTOR_SPACE_ID: init.spaceId,
          VEKTOR_JOB_TOKEN: init.jobToken,
        };
        const envArgs = Object.entries(env).map(([key, value]) => `${key}=${value}`);
        const session = await openAcpSession(
          spawnTransport([
            ...manager,
            "run",
            id,
            "--",
            "env",
            ...envArgs,
            ...options.inner,
          ]),
          {
            cwd,
            mcpServers: [],
            policy: { ...init.policy, workdir: cwd, autoApprove: true, readonly: false },
          },
        );
        if (name) retainEnvironment(name);
        let closed = false;
        return {
          ...session,
          async prompt(text, onUpdate) {
            if (name) touchEnvironment(name);
            return session.prompt(text, onUpdate);
          },
          screen: () => openScreen(manager, id),
          async close() {
            if (closed) return;
            closed = true;
            try {
              await session.close();
            } finally {
              if (name) releaseEnvironment(name);
              else await stop();
            }
          },
        };
      } catch (error) {
        if (!name) await stop();
        throw error;
      }
    },
  };
}
