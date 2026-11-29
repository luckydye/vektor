import { posix } from "node:path";
import type { Bash } from "just-bash";
import type { CapabilityTable } from "#jobs/runtime/types.ts";
import { RUNTIME_PRELUDE } from "#jobs/runtime/prelude.ts";
import { runScriptVm } from "#platform/bun/vm.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import { callTool as callVektorTool, isToolImage, type VektorMcpConfig } from "./tools.ts";

/**
 * The agent's JavaScript tool: a Boa VM (the same runtime as workflows) with a
 * small, explicit API. It can call Vektor tools and reach the session's shell
 * files, so data work does not have to be spelled as a jq pipeline.
 */

const CODE_PRELUDE = `${RUNTIME_PRELUDE}
(() => {
  const g = globalThis;
  const call = (name, ...args) =>
    name === "log" ? __log(args[0]) : __hostCall(name, ...args);

  const format = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return value.stack || value.name + ": " + value.message;
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (typeof value === "object") {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    return String(value);
  };
  const log = (...parts) => call("log", parts.map(format).join(" "));
  g.console = { log, info: log, debug: log, warn: log, error: log, trace: log };

  g.vektor = (name, args) => call("vektor", String(name), args === undefined ? {} : args);
  g.sleep = (ms) => call("sleep", Math.max(0, Number(ms) || 0));

  g.readFile = (path) => call("readFile", String(path));
  g.readBytes = (path) => call("readBytes", String(path));
  g.writeFile = (path, content) => call("writeFile", String(path), content);
  g.listFiles = (dir) =>
    call("listFiles", dir === undefined || dir === null ? "" : String(dir));
  g.exists = (path) => call("exists", String(path));

  g.fetch = async (url, init) => {
    const options = init || {};
    const raw = await call("fetch", String(url), {
      method: options.method || "GET",
      headers: options.headers || {},
      body: options.body === undefined ? null : options.body,
      redirect: options.redirect || "follow",
    });
    const bytes = raw.body instanceof Uint8Array ? raw.body : new Uint8Array(0);
    const headerValues = Object.create(null);
    for (const [name, value] of Object.entries(raw.headers || {})) {
      headerValues[String(name).toLowerCase()] = String(value);
    }
    return {
      ok: raw.status >= 200 && raw.status < 300,
      status: raw.status,
      statusText: raw.statusText || "",
      url: raw.url || String(url),
      headers: {
        get: (name) => headerValues[String(name).toLowerCase()] ?? null,
        has: (name) =>
          Object.prototype.hasOwnProperty.call(headerValues, String(name).toLowerCase()),
        toJSON: () => headerValues,
      },
      async text() { return new TextDecoder().decode(bytes); },
      async json() { return JSON.parse(new TextDecoder().decode(bytes)); },
      async bytes() { return bytes; },
      async arrayBuffer() { return bytes.buffer; },
    };
  };
})();
`;

const MAX_LOG_CHARS = 100_000;
const TIMEOUT_MS = 60_000;

export async function runAgentCode(options: {
  code: string;
  /** Exposed to the script as `input`; `{}` when absent. */
  data?: unknown;
  bash: Bash;
  config: VektorMcpConfig;
  fetch: SafeFetch;
  signal?: AbortSignal;
}): Promise<{ logs: string[]; result: unknown }> {
  const { code, data, bash, config, fetch: safeFetch, signal } = options;

  const readPath = (path: unknown): string => {
    if (typeof path !== "string" || !path.trim()) {
      throw new Error("path must be a non-empty string");
    }
    return bash.fs.resolvePath(bash.getCwd(), path);
  };

  const capabilities: CapabilityTable = {
    vektor: (async (name: unknown, args: unknown) => {
      const result = await callVektorTool(config, String(name), args ?? {});
      // An image belongs in the conversation, not as a base64 blob in the VM.
      if (isToolImage(result)) {
        return { kind: result.kind, key: result.key, description: result.description };
      }
      return result;
    }) as never,

    readFile: (async (path: unknown) =>
      await bash.fs.readFile(readPath(path), "utf8")) as never,

    readBytes: (async (path: unknown) =>
      await bash.fs.readFileBuffer(readPath(path))) as never,

    writeFile: (async (path: unknown, content: unknown) => {
      if (typeof content !== "string" && !(content instanceof Uint8Array)) {
        throw new Error("writeFile expects a string or Uint8Array");
      }
      const resolved = readPath(path);
      const parent = posix.dirname(resolved);
      if (!(await bash.fs.exists(parent))) {
        await bash.fs.mkdir(parent, { recursive: true });
      }
      await bash.fs.writeFile(
        resolved,
        content,
        typeof content === "string" ? "utf8" : undefined,
      );
      return null;
    }) as never,

    listFiles: (async (rawDir: unknown) => {
      const dir =
        typeof rawDir === "string" && rawDir ? readPath(rawDir) : bash.getCwd();
      const names = await bash.fs.readdir(dir);
      return await Promise.all(
        names.map(async (name) => {
          const path = bash.fs.resolvePath(dir, name);
          const info = await bash.fs.lstat(path);
          return {
            name,
            type: info.isDirectory
              ? "directory"
              : info.isSymbolicLink
                ? "symlink"
                : "file",
            size: info.size,
          };
        }),
      );
    }) as never,

    exists: (async (path: unknown) => await bash.fs.exists(readPath(path))) as never,

    sleep: (async (ms: unknown) => {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, Number(ms) || 0)),
      );
      return null;
    }) as never,

    fetch: (async (rawUrl: unknown, rawInit: unknown) => {
      const init = (rawInit ?? {}) as {
        method?: string;
        headers?: Record<string, string>;
        body?: BodyInit | null;
        redirect?: RequestRedirect;
      };
      const response = await safeFetch(String(rawUrl), {
        method: (init.method ?? "GET").toUpperCase(),
        headers: init.headers,
        body: init.body ?? undefined,
        redirect: init.redirect ?? "follow",
        signal,
      });
      return {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
        url: response.url,
        redirected: response.redirected,
        body: new Uint8Array(await response.arrayBuffer()),
      };
    }) as never,
  };

  const logs: string[] = [];
  let logChars = 0;
  let logsTruncated = false;
  const execution = runScriptVm({
    prelude: CODE_PRELUDE,
    script: code,
    inputs: (data ?? {}) as Record<string, unknown>,
    capabilities,
    onLog: (line) => {
      if (logsTruncated) return;
      if (logChars + line.length > MAX_LOG_CHARS) {
        logsTruncated = true;
        logs.push("(log output truncated)");
        return;
      }
      logChars += line.length;
      logs.push(line);
    },
    timeoutMs: TIMEOUT_MS,
    signal,
  });
  try {
    const result = await execution.result;
    return { logs, result: result ?? null };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(logs.length ? `${message}\n\nConsole:\n${logs.join("\n")}` : message);
  }
}
