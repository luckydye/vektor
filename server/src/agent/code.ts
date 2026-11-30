import { posix } from "node:path";
import type { Bash } from "just-bash";
import { RUNTIME_PRELUDE } from "#jobs/runtime/prelude.ts";
import type { CapabilityTable } from "#jobs/runtime/types.ts";
import type { VmEvent } from "#native/exec/index.d.ts";
import { getNativeExec, type NativeExecAddon } from "#platform/bun/native.ts";
import type { SafeFetch } from "#utils/ssrf.ts";
import {
  callTool as callVektorTool,
  isToolImage,
  type VektorMcpConfig,
} from "./tools.ts";

/**
 * The agent's JavaScript tool: a Boa VM (the same runtime as workflows) with a
 * small, explicit API. One VM lives for the whole chat/thread, so calls do not
 * pay to rebuild the context or re-evaluate the prelude. The VM is created
 * lazily on the first call and disposed with its session.
 */

const CODE_PRELUDE = `${RUNTIME_PRELUDE}
(() => {
  const g = globalThis;
  const call = (name, ...args) =>
    name === "log" ? __log(args[0]) : __hostCall(name, ...args);
  const callBytes = (name, bytes, ...args) => __hostCallBytes(name, bytes, ...args);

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
  g.writeBytes = (path, content) => callBytes("writeBytes", content, String(path));
  g.listFiles = (dir) =>
    call("listFiles", dir === undefined || dir === null ? "" : String(dir));
  g.exists = (path) => call("exists", String(path));
  g.fileInfo = (path) => call("fileInfo", String(path));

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

  // The VM is warm for the chat, but each call is isolated. Lock the global
  // object and the built-in prototypes so a script cannot leave state behind
  // for the next one; use input or files to pass data between calls.
  const freeze = (value) => {
    try { Object.freeze(value); } catch {}
  };
  freeze(g.console);
  for (const name of [
    "Object", "Array", "Function", "String", "Number", "Boolean", "RegExp",
    "Date", "Promise", "Error", "TypeError", "RangeError", "SyntaxError",
    "ReferenceError", "EvalError", "URIError", "Map", "Set", "WeakMap",
    "WeakSet", "ArrayBuffer", "DataView", "Uint8Array", "Uint8ClampedArray",
    "Int8Array", "Uint16Array", "Int16Array", "Uint32Array", "Int32Array",
    "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
    "Symbol", "JSON", "Math", "Reflect",
  ]) {
    const value = g[name];
    if (!value || (typeof value !== "object" && typeof value !== "function")) continue;
    if (typeof value === "function" && value.prototype) freeze(value.prototype);
    freeze(value);
  }
  freeze(g);
})();
`;

/**
 * The resident guest loop. Each tool call sends it one task; it evaluates the
 * task's code in the same global context, then hands the result back. The loop
 * itself waits in `nextTask`, which is a normal host call and therefore costs
 * nothing while the chat is idle.
 */
const DISPATCHER = String.raw`
while (true) {
  const task = await __hostCall("__codeTask");
  if (!task) break;
  let outcome;
  try {
    const fn = new Function("input", '"use strict"; return (async () => {\n' + task.code + '\n})()');
    outcome = { ok: true, value: await fn(task.input) };
  } catch (error) {
    outcome = { ok: false, error: error && error.stack ? error.stack : String(error) };
  }
  await __hostCall("__codeResult", outcome);
}
return { stopped: true };
`;

/** Collected for error messages; only a tail of this reaches the model. */
const MAX_COLLECTED_LOG_CHARS = 100_000;
/** The model gets a bounded result, never the whole payload. */
const MAX_RESULT_CHARS = 4_000;
const MAX_MODEL_LOG_CHARS = 4_000;
/** A single script's wall clock; the VM stays alive between calls. */
const EVAL_TIMEOUT_MS = 60_000;
/** How long an unused chat keeps its warm VM. */
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;

export type CodeResult = { logs: string[]; result: unknown; hint?: string };

type PendingEval = {
  logs: string[];
  logChars: number;
  logsTruncated: boolean;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (value: CodeResult) => void;
  reject: (error: Error) => void;
};

/** Bytes cross the JSON host-call bridge as a one-key envelope. */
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

/**
 * A large result stays out of the model context. The preview shows the shape
 * and the start; the caller can write the full value to a file and read it in
 * parts if it needs all of it.
 */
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

export class CodeVm {
  readonly #bash: Bash;
  readonly #config: { current: VektorMcpConfig };
  readonly #safeFetch: SafeFetch;
  readonly #capabilities: CapabilityTable;

  #native: NativeExecAddon | null = null;
  #vmId: number | null = null;
  /** Bumped when a VM is discarded, so a dying thread's events are ignored. */
  #generation = 0;
  #taskCallId: string | null = null;
  #queuedTask: { code: string; input: unknown } | null = null;
  #pending: PendingEval | null = null;

  constructor(options: {
    bash: Bash;
    config: { current: VektorMcpConfig };
    fetch: SafeFetch;
  }) {
    this.#bash = options.bash;
    this.#config = options.config;
    this.#safeFetch = options.fetch;

    this.#capabilities = {
      vektor: (async (name: unknown, args: unknown) => {
        const result = await callVektorTool(
          this.#config.current,
          String(name),
          args ?? {},
        );
        // An image belongs in the conversation, not as a base64 blob in the VM.
        if (isToolImage(result)) {
          return { kind: result.kind, key: result.key, description: result.description };
        }
        return result;
      }) as never,

      readFile: (async (path: unknown) =>
        await this.#bash.fs.readFile(this.#resolvePath(path), "utf8")) as never,

      readBytes: (async (path: unknown) =>
        await this.#bash.fs.readFileBuffer(this.#resolvePath(path))) as never,

      writeFile: (async (path: unknown, content: unknown) => {
        if (typeof content !== "string") {
          throw new Error(
            "writeFile expects a string; use writeBytes for binary content",
          );
        }
        return await this.#writeFile(path, content);
      }) as never,

      writeBytes: (async (path: unknown, content: unknown) => {
        if (!(content instanceof Uint8Array)) {
          throw new Error("writeBytes expects a Uint8Array");
        }
        return await this.#writeFile(path, content);
      }) as never,

      listFiles: (async (rawDir: unknown) => {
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
      }) as never,

      exists: (async (path: unknown) =>
        await this.#bash.fs.exists(this.#resolvePath(path))) as never,

      fileInfo: (async (path: unknown) => {
        const info = await this.#bash.fs.stat(this.#resolvePath(path));
        return {
          size: info.size,
          directory: info.isDirectory,
          symlink: info.isSymbolicLink,
          mtime: info.mtime.toISOString(),
        };
      }) as never,

      sleep: (async (ms: unknown) => {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
        return null;
      }) as never,

      fetch: (async (rawUrl: unknown, rawInit: unknown) => {
        const init = (rawInit ?? {}) as {
          method?: string;
          headers?: Record<string, string>;
          body?: unknown;
          redirect?: RequestRedirect;
        };
        const response = await this.#safeFetch(String(rawUrl), {
          method: (init.method ?? "GET").toUpperCase(),
          headers: init.headers,
          body: (decodeBytes(init.body) ?? undefined) as BodyInit | undefined,
          redirect: init.redirect ?? "follow",
          signal: this.#pending?.signal,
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
      }) as never,
    };
  }

  async eval(code: string, data?: unknown, signal?: AbortSignal): Promise<CodeResult> {
    if (typeof code !== "string" || !code.trim()) {
      throw new Error('javascript requires a non-empty "code".');
    }
    if (this.#pending) {
      throw new Error("A javascript call is already running in this chat.");
    }

    if (!this.#native) {
      this.#native = await getNativeExec();
    }
    const native = this.#native;
    if (this.#vmId === null) {
      const generation = ++this.#generation;
      this.#vmId = native.vmCreate(
        CODE_PRELUDE,
        DISPATCHER,
        {},
        { timeoutMs: IDLE_TIMEOUT_MS },
        (event) => {
          if (generation !== this.#generation) return;
          try {
            this.#onEvent(event);
          } catch (error) {
            this.#fail(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
    }

    return await new Promise((resolve, reject) => {
      const pending: PendingEval = {
        logs: [],
        logChars: 0,
        logsTruncated: false,
        signal,
        resolve,
        reject,
      };
      pending.timer = setTimeout(() => {
        this.#fail(new Error(`javascript timed out after ${EVAL_TIMEOUT_MS}ms`));
      }, EVAL_TIMEOUT_MS);
      this.#pending = pending;

      if (signal) {
        if (signal.aborted) {
          this.#fail(new Error("cancelled"));
          return;
        }
        pending.onAbort = () => this.#fail(new Error("cancelled"));
        signal.addEventListener("abort", pending.onAbort, { once: true });
      }

      try {
        this.#dispatch({ code, input: data ?? {} });
      } catch (error) {
        this.#fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  dispose(): void {
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      this.#clearPending(pending);
      pending.reject(new Error("javascript session closed"));
    }
    this.#destroyVm();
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

  #dispatch(task: { code: string; input: unknown }): void {
    if (!this.#native || this.#vmId === null) {
      throw new Error("javascript VM is not running");
    }
    if (this.#taskCallId !== null) {
      const callId = this.#taskCallId;
      this.#taskCallId = null;
      this.#native.vmResolve(this.#vmId, callId, task);
      return;
    }
    this.#queuedTask = task;
  }

  #onEvent(event: VmEvent): void {
    switch (event.type) {
      case "log":
        this.#appendLog(event.message ?? "");
        return;
      case "call":
        this.#handleCall(event);
        return;
      case "done":
        this.#fail(new Error("javascript VM ended unexpectedly"));
        return;
      case "error":
        this.#fail(new Error(event.message ?? "javascript failed"));
        return;
    }
  }

  #handleCall(event: VmEvent): void {
    const { callId, name } = event;
    if (!callId || !name || !this.#native || this.#vmId === null) return;

    // The dispatcher's own calls. They are handled before user capabilities so
    // code cannot replace them.
    if (name === "__codeTask") {
      const task = this.#queuedTask;
      this.#queuedTask = null;
      if (task) {
        this.#native.vmResolve(this.#vmId, callId, task);
      } else {
        this.#taskCallId = callId;
      }
      return;
    }
    if (name === "__codeResult") {
      this.#native.vmResolve(this.#vmId, callId, null);
      this.#finish(event.args?.[0]);
      return;
    }

    const capability = this.#capabilities[name];
    if (!capability) {
      this.#native.vmReject(this.#vmId, callId, `"${name}" is not available`);
      return;
    }

    // A capability can outlive its VM (a slow fetch, a sleep). Resolve only if
    // the VM that asked is still the current one; another VM's call ids are
    // unrelated.
    const vmId = this.#vmId;
    const generation = this.#generation;
    void (async () => {
      try {
        const args = [...(event.args ?? [])] as unknown[];
        if (event.bytes) args.push(event.bytes);
        const value = await capability(...(args as never[]));
        if (this.#native && this.#vmId === vmId && this.#generation === generation) {
          if (value instanceof Uint8Array) {
            this.#native.vmResolveBytes(
              vmId,
              callId,
              Buffer.from(value.buffer, value.byteOffset, value.byteLength),
            );
          } else {
            this.#native.vmResolve(vmId, callId, value ?? null);
          }
        }
      } catch (error) {
        if (this.#native && this.#vmId === vmId && this.#generation === generation) {
          this.#native.vmReject(
            vmId,
            callId,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    })();
  }

  #finish(raw: unknown): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = null;
    this.#clearPending(pending);

    const outcome = raw as { ok?: boolean; value?: unknown; error?: string } | null;
    if (outcome && outcome.ok === false) {
      pending.reject(
        new Error(withLogs(String(outcome.error ?? "javascript failed"), pending.logs)),
      );
      return;
    }

    const value = outcome?.value ?? null;
    const result = summarizeResult(value);
    pending.resolve({
      logs: formatLogs(pending.logs),
      result,
      ...(result !== value
        ? {
            hint: "The full result was left out of the context. Write it to a file and read it in parts if you need all of it.",
          }
        : {}),
    });
  }

  #fail(error: Error): void {
    const pending = this.#pending;
    this.#pending = null;
    if (pending) {
      this.#clearPending(pending);
      pending.reject(new Error(withLogs(error.message, pending.logs)));
    }
    this.#destroyVm();
  }

  #clearPending(pending: PendingEval): void {
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
  }

  #appendLog(message: string): void {
    const pending = this.#pending;
    if (!pending || pending.logsTruncated) return;
    if (pending.logChars + message.length > MAX_COLLECTED_LOG_CHARS) {
      pending.logsTruncated = true;
      pending.logs.push("(log output truncated)");
      return;
    }
    pending.logChars += message.length;
    pending.logs.push(message);
  }

  #destroyVm(): void {
    const native = this.#native;
    const vmId = this.#vmId;
    this.#vmId = null;
    this.#generation++;
    this.#taskCallId = null;
    this.#queuedTask = null;
    if (native && vmId !== null) native.vmDestroy(vmId);
  }
}
