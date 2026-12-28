import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestServerProcess {
  kill(): void;
}

export interface TestUserSession {
  userId: string;
  token: string;
  email: string;
  name: string;
}

const APP_DIR = process.cwd();

export function testBaseUrl(port: number): string {
  const external = process.env.VEKTOR_TEST_BASE_URL;
  return external ? new URL(external).origin : `http://127.0.0.1:${port}`;
}

export async function waitForServer(
  baseUrl: string,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/spaces`);
      if (res.status < 500) return;
    } catch {}
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Server did not become ready within ${timeoutMs}ms`);
}

export function testServerCommand(port: number): string[] {
  const binary = process.env.VEKTOR_TEST_BINARY;
  return binary
    ? [binary, "serve", "--port", String(port)]
    : ["bun", "./src/server.ts", "--port", String(port)];
}

const WRANGLER = "./node_modules/.bin/wrangler";

/** The same server as a Cloudflare Worker, on a local runtime with storage of its own. */
function testWorkerCommand(
  port: number,
  env: Record<string, string | undefined>,
): string[] {
  const vars = Object.entries({ VEKTOR_RATE_LIMIT: "0", ...env }).flatMap(
    ([name, value]) => (value === undefined ? [] : ["--var", `${name}:${value}`]),
  );
  const storage = `--persist-to=${mkdtempSync(join(tmpdir(), "vektor-worker-"))}`;
  const migration = Bun.spawnSync(
    [WRANGLER, "d1", "migrations", "apply", "DB", "--local", storage],
    {
      cwd: APP_DIR,
      env: { ...childEnv(), PATH: nodePath(), CI: "1", WRANGLER_SEND_METRICS: "false" },
    },
  );
  if (!migration.success) throw new Error(migration.stderr.toString());
  return [
    WRANGLER,
    "dev",
    "--local",
    "--ip=127.0.0.1",
    `--port=${port}`,
    "--inspector-port=0",
    "--show-interactive-dev-session=false",
    storage,
    ...vars,
  ];
}

const VITE_INJECTED = new Set([
  "BASE_URL",
  "DEV",
  "MODE",
  "PROD",
  "SSR",
  "TEST",
  "VITEST",
]);

/** Without the `node` that `bunx --bun` puts first, which is Bun and cannot run wrangler. */
function nodePath(): string | undefined {
  return process.env.PATH?.split(":")
    .filter((directory) => !directory.includes("/bun-node-"))
    .join(":");
}

function childEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !VITE_INJECTED.has(key) && !key.startsWith("VITEST_"),
    ),
  );
}

/** Keeps its databases in memory, unless the spec names a data folder to restart from or look into. */
export function startTestServer(
  port: number,
  env: Record<string, string | undefined>,
): TestServerProcess {
  if (process.env.VEKTOR_TEST_BASE_URL) {
    const overrides = Object.keys(env);
    if (overrides.length > 0) {
      throw new Error(
        `VEKTOR_TEST_BASE_URL is set, but this spec configures its server with ${overrides.join(", ")}`,
      );
    }
    return { kill() {} };
  }

  const logPath = process.env.VEKTOR_TEST_SERVER_LOG;
  const sink = logPath ? Bun.file(logPath).writer() : undefined;

  const command =
    process.env.VEKTOR_TEST_WORKER === "1"
      ? testWorkerCommand(port, env)
      : testServerCommand(port);
  const child = Bun.spawn(command, {
    env: {
      ...childEnv(),
      PATH: nodePath(),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      VEKTOR_RATE_LIMIT: "0",
      VEKTOR_IN_MEMORY_DB: env.VEKTOR_DATA_DIR ? "0" : "1",
      WRANGLER_SEND_METRICS: "false",
      ...env,
    },
    stdout: sink ? "pipe" : "ignore",
    stderr: sink ? "pipe" : "ignore",
    cwd: APP_DIR,
  });

  if (sink) {
    for (const stream of [child.stdout, child.stderr]) {
      void (async () => {
        for await (const chunk of stream as ReadableStream<Uint8Array>) {
          sink.write(chunk);
          sink.flush();
        }
      })();
    }
  }

  return child;
}

function jsonHeaders(options: RequestInit, sessionToken?: string): Headers {
  const headers = new Headers(options.headers);
  if (sessionToken) {
    headers.set("Cookie", `vektor.session_token=${sessionToken}`);
  }
  headers.set("Content-Type", "application/json");
  return headers;
}

export function createApiRequest(baseUrl: string) {
  return (path: string, options: RequestInit = {}): Promise<Response> => {
    return fetch(`${baseUrl}${path}`, { ...options, headers: jsonHeaders(options) });
  };
}

export function createSessionApiRequest(baseUrl: string) {
  return (
    path: string,
    sessionToken: string,
    options: RequestInit = {},
  ): Promise<Response> => {
    return fetch(`${baseUrl}${path}`, {
      ...options,
      headers: jsonHeaders(options, sessionToken),
    });
  };
}

export function createPageRequest(baseUrl: string) {
  return (path: string, sessionToken: string): Promise<Response> => {
    const headers = new Headers();
    if (sessionToken) {
      headers.set("Cookie", `vektor.session_token=${sessionToken}`);
    }
    return fetch(`${baseUrl}${path}`, { headers, redirect: "manual" });
  };
}

export function sessionTokenFromSignUp(response: Response, token: string): string {
  const match = response.headers
    .get("set-cookie")
    ?.match(/vektor\.session_token=([^;]+)/);
  return match?.[1] ?? `${token}.${Buffer.from(token).toString("base64")}`;
}

export async function createTestUser(
  baseUrl: string,
  name: string,
  emailPrefix = "test",
): Promise<TestUserSession> {
  const email = `${emailPrefix}-${Date.now()}-${Math.random()}@example.com`;
  const response = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "TestPassword123!", name }),
  });

  if (!response.ok) {
    throw new Error(`Failed to create test user: ${response.statusText}`);
  }

  const data = await response.json();
  return {
    userId: data.user.id,
    token: sessionTokenFromSignUp(response, data.token),
    email,
    name: data.user.name,
  };
}
