(call, extend) => {
  const g = {};

  // ── logging ────────────────────────────────────────────────────────────────
  const format = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof Error) {
      // Boa's stack lists only the frames; other engines may start it with the message.
      const stack = value.stack || "";
      return stack.startsWith(String(value)) ? stack : (value + "\n" + stack).trimEnd();
    }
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
  g.log = (...parts) => { call("log", parts.map(format).join(" ")); };
  g.console = { log: g.log, info: g.log, debug: g.log, warn: g.log, error: g.log, trace: g.log };

  // ── timers ─────────────────────────────────────────────────────────────────
  // Timers are host calls, which means a sleeping VM costs nothing and a
  // cancelled run does not wait out its timers.
  let nextTimer = 1;
  const cancelled = new Set();
  g.setTimeout = (fn, ms, ...args) => {
    const id = nextTimer++;
    call("sleep", Math.max(0, Number(ms) || 0)).then(() => {
      if (!cancelled.delete(id)) fn(...args);
    });
    return id;
  };
  g.clearTimeout = (id) => { cancelled.add(id); };
  g.setInterval = () => {
    throw new Error("setInterval is not available; use a loop with await sleep(ms)");
  };
  g.clearInterval = () => {};
  g.sleep = (ms) => call("sleep", Math.max(0, Number(ms) || 0));

  // ── fetch ──────────────────────────────────────────────────────────────────
  g.Headers = class Headers {
    constructor(init) {
      this._map = new Map();
      this._setCookies = [];
      if (init instanceof Headers) {
        for (const [k, v] of init._map) this._map.set(k, v);
        this._setCookies = init._setCookies.slice();
      } else if (Array.isArray(init)) {
        for (const [k, v] of init) this.set(k, v);
      } else if (init && typeof init === "object") {
        for (const k of Object.keys(init)) this.set(k, init[k]);
      }
    }
    set(k, v) { this._map.set(String(k).toLowerCase(), String(v)); }
    append(k, v) {
      const key = String(k).toLowerCase();
      if (key === "set-cookie") { this._setCookies.push(String(v)); return; }
      const existing = this._map.get(key);
      this._map.set(key, existing ? existing + ", " + v : String(v));
    }
    get(k) { const v = this._map.get(String(k).toLowerCase()); return v === undefined ? null : v; }
    has(k) { return this._map.has(String(k).toLowerCase()); }
    delete(k) { this._map.delete(String(k).toLowerCase()); }
    getSetCookie() { return this._setCookies.slice(); }
    forEach(fn) { for (const [k, v] of this._map) fn(v, k, this); }
    keys() { return this._map.keys(); }
    values() { return this._map.values(); }
    entries() { return this._map.entries(); }
    [Symbol.iterator]() { return this._map.entries(); }
    toJSON() { return Object.fromEntries(this._map); }
  };

  // The host returns a plain description of the response; the body arrives as
  // bytes exactly once, and the reader methods decode from it.
  const makeResponse = (raw) => {
    const headers = new g.Headers(raw.headers || {});
    for (const cookie of raw.setCookies || []) headers.append("set-cookie", cookie);
    const bytes = raw.body instanceof Uint8Array ? raw.body : new Uint8Array(0);
    let used = false;
    const consume = () => {
      if (used) throw new TypeError("Body has already been consumed");
      used = true;
    };
    return {
      ok: raw.status >= 200 && raw.status < 300,
      status: raw.status,
      statusText: raw.statusText || "",
      redirected: !!raw.redirected,
      url: raw.url || "",
      headers,
      async text() { consume(); return new TextDecoder().decode(bytes); },
      async json() { consume(); return JSON.parse(new TextDecoder().decode(bytes)); },
      async bytes() { consume(); return bytes; },
      async arrayBuffer() { consume(); return bytes.buffer; },
    };
  };

  // A host function that answers like fetch: extensions of the scope reuse it.
  const request = async (name, url, init) => {
    const options = init || {};
    const headers = {};
    if (options.headers) {
      const h = options.headers instanceof g.Headers ? options.headers : new g.Headers(options.headers);
      h.forEach((v, k) => { headers[k] = v; });
    }
    const raw = await call(name, url, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined || options.body === null ? null : options.body,
      redirect: options.redirect || "follow",
    });
    return makeResponse(raw);
  };
  g.fetch = (resource, init) =>
    request("fetch", resource && resource.href ? resource.href : String(resource), init);

  // URL, URLSearchParams, crypto, structuredClone, TextEncoder/TextDecoder and
  // btoa/atob are provided by the engine, not here: they are platform primitives
  // Boa lacks, not capabilities. See src/vm/web.rs.
  g.hash = (algorithm, data) => call("hash", algorithm, data);
  g.hmac = (algorithm, key, data, encoding) => call("hmac", algorithm, key, data, encoding);

  // ── a process stub ─────────────────────────────────────────────────────────
  // Bundled npm code routinely reads process.env.NODE_ENV. The env is empty on
  // purpose: host environment variables are not the guest's business, and
  // secrets come from getSecret().
  g.process = {
    env: {},
    argv: [],
    platform: "vektor",
    version: "vektor",
    cwd: () => "/",
    nextTick: (fn, ...args) => { Promise.resolve().then(() => fn(...args)); },
    exit: () => { throw new Error("process.exit is not available in a job"); },
  };

  // ── results ────────────────────────────────────────────────────────────────
  // Workflow scripts return a value; bundled jobs cannot use a top-level return,
  // so they declare their outputs with this instead.
  g.output = (outputs) => call("output", outputs);

  // ── steps ──────────────────────────────────────────────────────────────────
  g.runJob = (extensionId, jobId, inputs) => call("runJob", extensionId, jobId, inputs);

  // ── archives ──────────────────────────────────────────────────────────────
  // Host-side because the JS implementations are large bundles and slow to
  // interpret; this keeps jobs small and the parsing at native speed.
  g.zip = {
    read: (bytes) => call("zipRead", bytes),
    write: (entries) => call("zipWrite", entries),
  };

  // ── scratch space and tools ────────────────────────────────────────────────
  // Every path is relative to a private per-run directory; absolute paths and
  // traversal are rejected by the host.
  g.scratch = {
    read: (path) => call("scratchRead", path),
    readText: (path) => call("scratchReadText", path),
    write: (path, content) => call("scratchWrite", path, content),
    list: (dir) => call("scratchList", dir),
    remove: (path) => call("scratchRemove", path),
    mkdir: (path) => call("scratchMkdir", path),
  };
  g.exec = (command, args, options) => call("exec", command, args || [], options || {});
  return Object.assign(g, extend(call, request));
}
