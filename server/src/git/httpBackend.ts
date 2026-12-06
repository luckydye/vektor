import { basename, dirname, join } from "node:path";
import { gitExecPath } from "./run.ts";

export interface BackendRequest {
  dir: string;
  path: string;
  method: string;
  query: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  remoteUser: string;
}

export interface BackendResponse {
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array>;
}

function environment(
  request: BackendRequest,
  projectRoot: string,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_PROJECT_ROOT: projectRoot,
    GIT_HTTP_EXPORT_ALL: "1",
    PATH_INFO: `/${basename(request.dir)}/${request.path}`,
    REQUEST_METHOD: request.method,
    QUERY_STRING: request.query,
    REMOTE_USER: request.remoteUser,
  };

  const contentType = request.headers.get("content-type");
  if (contentType) env.CONTENT_TYPE = contentType;
  const contentLength = request.headers.get("content-length");
  if (contentLength) env.CONTENT_LENGTH = contentLength;
  const encoding = request.headers.get("content-encoding");
  if (encoding) env.HTTP_CONTENT_ENCODING = encoding;
  const protocol = request.headers.get("git-protocol");
  if (protocol) env.GIT_PROTOCOL = protocol;

  return env;
}

async function readCgiHeaders(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ status: number; headers: Headers; rest: Uint8Array }> {
  let buffered = new Uint8Array(0);
  let split = -1;

  while (split === -1) {
    const { done, value } = await reader.read();
    if (done) break;
    const next = new Uint8Array(buffered.length + value.length);
    next.set(buffered);
    next.set(value, buffered.length);
    buffered = next;
    split = Buffer.from(buffered).indexOf("\r\n\r\n");
  }
  if (split === -1) throw new Error("git-http-backend produced no CGI headers");

  const headers = new Headers();
  let status = 200;
  for (const line of Buffer.from(buffered.subarray(0, split)).toString().split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
    else headers.set(name, value);
  }

  return { status, headers, rest: buffered.subarray(split + 4) };
}

export async function runHttpBackend(request: BackendRequest): Promise<BackendResponse> {
  const backend = join(await gitExecPath(), "git-http-backend");
  const projectRoot = dirname(request.dir);

  const proc = Bun.spawn([backend], {
    env: environment(request, projectRoot),
    stdin: request.body ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const reader = proc.stdout.getReader();
  const { status, headers, rest } = await readCgiHeaders(reader);

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (rest.length > 0) controller.enqueue(rest);
    },
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(value);
    },
    cancel() {
      proc.kill();
    },
  });

  return { status, headers, body };
}
