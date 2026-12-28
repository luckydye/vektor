import { posix } from "node:path";
import { inflateSync } from "node:zlib";
import type { Bash } from "just-bash";
import type { AgentFetch } from "#agent-lib/types.ts";

const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/** What a script reaches of its host. Bytes come as the last argument, and go back, as `Uint8Array`. */
export interface ScriptHost {
  call(name: string, args: unknown[]): Promise<unknown>;
  log(line: string): void;
}

/** Runs untrusted JavaScript apart from the host, in a sandbox of its own for every script. */
export type RunScript = (
  script: { prelude: string; code: string; input: unknown },
  host: ScriptHost,
  signal: AbortSignal,
) => Promise<unknown>;

/** Functions of the host that scripts can call by name; arguments and results travel as JSON. */
export type ScriptFunctions = Record<string, (...args: unknown[]) => unknown>;

const codePrelude = (functions: string[]) => `
(() => {
  const g = globalThis;
  const call = (name, ...args) =>
    name === "log" ? __log(args[0]) : __hostCall(name, ...args);
  const callBytes = (name, bytes, ...args) => __hostCallBytes(name, bytes, ...args);

  const format = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) return (value + "\\n" + (value.stack || "")).trimEnd();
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

  for (const name of ${JSON.stringify(functions)}) g[name] = (...args) => call(name, ...args);
  g.sleep = (ms) => call("sleep", Math.max(0, Number(ms) || 0));

  g.readFile = (path) => call("readFile", String(path));
  g.readBytes = (path) => call("readBytes", String(path));
  g.writeFile = (path, content) => call("writeFile", String(path), content);
  g.writeBytes = (path, content) => callBytes("writeBytes", content, String(path));
  g.listFiles = (dir) =>
    call("listFiles", dir === undefined || dir === null ? "" : String(dir));
  g.exists = (path) => call("exists", String(path));
  g.fileInfo = (path) => call("fileInfo", String(path));

  // Compressed payloads are decoded on the host: PDF FlateDecode streams and
  // PNG IDAT chunks are zlib-wrapped, and a guest inflate would spend the whole
  // timeout in the interpreter. Archives stay with the shell's zip/unzip; there
  // is no DecompressionStream, Blob or Response in this VM.
  g.zlib = {
    inflate: (bytes) => callBytes("inflate", bytes),
  };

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

const MAX_COLLECTED_LOG_CHARS = 100_000;
const MAX_RESULT_CHARS = 4_000;
const MAX_MODEL_LOG_CHARS = 4_000;
const EVAL_TIMEOUT_MS = 60_000;

type CodeResult = { logs: string[]; result: unknown; hint?: string };

function decodeBytes(value: unknown): unknown {
  if (
    value &&
    typeof value === "object" &&
    typeof (value as { __bytes?: unknown }).__bytes === "string"
  ) {
    return Uint8Array.from(Buffer.from((value as { __bytes: string }).__bytes, "base64"));
  }
  return value;
}

function stringify(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? "undefined" : json;
  } catch {
    return String(value);
  }
}

function formatLogs(logs: string[]): string[] {
  const text = logs.join("\n");
  if (text.length <= MAX_MODEL_LOG_CHARS) return logs;
  return [
    `(${text.length - MAX_MODEL_LOG_CHARS} earlier characters omitted)\n${text.slice(-MAX_MODEL_LOG_CHARS)}`,
  ];
}

function withLogs(message: string, logs: string[]): string {
  const text = logs.join("\n");
  if (!text) return message;
  const tail =
    text.length > MAX_MODEL_LOG_CHARS
      ? `(${text.length - MAX_MODEL_LOG_CHARS} earlier characters omitted)\n${text.slice(-MAX_MODEL_LOG_CHARS)}`
      : text;
  return `${message}\n\nConsole:\n${tail}`;
}

function summarizeResult(value: unknown): unknown {
  const json = stringify(value);
  if (json.length <= MAX_RESULT_CHARS) return value;

  const summary: Record<string, unknown> = {
    truncated: true,
    type: Array.isArray(value) ? "array" : value === null ? "null" : typeof value,
    fullLength: json.length,
    preview: json.slice(0, 1_000),
  };
  if (Array.isArray(value)) summary.length = value.length;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    summary.keys = Object.keys(value).slice(0, 20);
  }
  return summary;
}

class ScriptLogs {
  readonly lines: string[] = [];
  #chars = 0;

  add(line: string): void {
    if (this.#chars > MAX_COLLECTED_LOG_CHARS) return;
    this.#chars += line.length;
    this.lines.push(
      this.#chars > MAX_COLLECTED_LOG_CHARS ? "(log output truncated)" : line,
    );
  }
}

export class JavascriptRunner {
  readonly #bash: Bash;
  readonly #fetch: AgentFetch;
  readonly #disposed = new AbortController();
  readonly #run: RunScript;
  readonly #functions: ScriptFunctions;

  constructor(options: {
    bash: Bash;
    fetch: AgentFetch;
    run: RunScript;
    functions: ScriptFunctions;
  }) {
    this.#bash = options.bash;
    this.#fetch = options.fetch;
    this.#run = options.run;
    this.#functions = options.functions;
  }

  #capabilities(signal: AbortSignal): ScriptFunctions {
    return {
      ...this.#functions,

      readFile: async (path: unknown) =>
        await this.#bash.fs.readFile(this.#resolvePath(path), "utf8"),

      readBytes: async (path: unknown) =>
        await this.#bash.fs.readFileBuffer(this.#resolvePath(path)),

      inflate: async (bytes: unknown) =>
        inflateSync(bytes as Uint8Array, {
          maxOutputLength: MAX_INFLATED_BYTES,
        }),

      writeFile: async (path: unknown, content: unknown) => {
        if (typeof content !== "string") {
          throw new Error(
            "writeFile expects a string; use writeBytes for binary content",
          );
        }
        return await this.#writeFile(path, content);
      },

      writeBytes: async (path: unknown, content: unknown) => {
        if (!(content instanceof Uint8Array)) {
          throw new Error("writeBytes expects a Uint8Array");
        }
        return await this.#writeFile(path, content);
      },

      listFiles: async (rawDir: unknown) => {
        const dir =
          typeof rawDir === "string" && rawDir
            ? this.#resolvePath(rawDir)
            : this.#bash.getCwd();
        const names = await this.#bash.fs.readdir(dir);
        return await Promise.all(
          names.map(async (name) => {
            const path = this.#bash.fs.resolvePath(dir, name);
            const info = await this.#bash.fs.lstat(path);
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
      },

      exists: async (path: unknown) =>
        await this.#bash.fs.exists(this.#resolvePath(path)),

      fileInfo: async (path: unknown) => {
        const info = await this.#bash.fs.stat(this.#resolvePath(path));
        return {
          size: info.size,
          directory: info.isDirectory,
          symlink: info.isSymbolicLink,
          mtime: info.mtime.toISOString(),
        };
      },

      sleep: async (ms: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
        return null;
      },

      fetch: async (rawUrl: unknown, rawInit: unknown) => {
        const init = (rawInit ?? {}) as {
          method?: string;
          headers?: Record<string, string>;
          body?: unknown;
          redirect?: RequestRedirect;
        };
        const response = await this.#fetch(String(rawUrl), {
          method: (init.method ?? "GET").toUpperCase(),
          headers: init.headers,
          body: (decodeBytes(init.body) ?? undefined) as BodyInit | undefined,
          redirect: init.redirect ?? "follow",
          signal,
        });
        return {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers),
          url: response.url,
          redirected: response.redirected,
          body: {
            __bytes: Buffer.from(await response.arrayBuffer()).toString("base64"),
          },
        };
      },
    };
  }

  async eval(code: string, input?: unknown, signal?: AbortSignal): Promise<CodeResult> {
    if (typeof code !== "string" || !code.trim()) {
      throw new Error('javascript requires a non-empty "code".');
    }
    const ended = AbortSignal.any([
      this.#disposed.signal,
      AbortSignal.timeout(EVAL_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]);
    const capabilities = this.#capabilities(ended);
    const logs = new ScriptLogs();
    try {
      const result = await this.#run(
        { prelude: codePrelude(Object.keys(this.#functions)), code, input: input ?? {} },
        {
          async call(name, args) {
            if (!Object.hasOwn(capabilities, name)) {
              throw new Error(`"${name}" is not available in this script`);
            }
            return await capabilities[name](...args);
          },
          log: (line) => logs.add(line),
        },
        ended,
      );
      const summary = summarizeResult(result);
      return {
        logs: formatLogs(logs.lines),
        result: summary,
        ...(summary !== result
          ? {
              hint: "The full result was left out of the context. Write it to a file and read it in parts if you need all of it.",
            }
          : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(withLogs(message, logs.lines), { cause: error });
    }
  }

  dispose(): void {
    this.#disposed.abort(new Error("javascript session closed"));
  }

  #resolvePath(path: unknown): string {
    if (typeof path !== "string" || !path.trim()) {
      throw new Error("path must be a non-empty string");
    }
    return this.#bash.fs.resolvePath(this.#bash.getCwd(), path);
  }

  async #writeFile(path: unknown, content: string | Uint8Array): Promise<null> {
    const resolved = this.#resolvePath(path);
    const parent = posix.dirname(resolved);
    if (!(await this.#bash.fs.exists(parent))) {
      await this.#bash.fs.mkdir(parent, { recursive: true });
    }
    await this.#bash.fs.writeFile(
      resolved,
      content,
      typeof content === "string" ? "utf8" : undefined,
    );
    return null;
  }
}
