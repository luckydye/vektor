(host, extra = {}) => {
  const toBase64 = (bytes) => {
    let text = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
      text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(text);
  };
  const plain = (v) =>
    v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype;
  const map = (v, leaf) =>
    Array.isArray(v)
      ? v.map(leaf)
      : plain(v)
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, leaf(x)]))
        : v;
  const encode = (v) => (v instanceof Uint8Array ? { __bytes: toBase64(v) } : map(v, encode));
  const decode = (v) =>
    plain(v) && typeof v.__bytes === "string"
      ? Uint8Array.from(atob(v.__bytes), (c) => c.charCodeAt(0))
      : map(v, decode);

  const send = async (name, args) => {
    const response = await fetch(host.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + host.token },
      body: JSON.stringify({ name, args }),
    });
    const { value, error } = await response.json();
    if (error !== undefined) throw new Error(error);
    return value;
  };
  // Logs go in order, and all of them before the result.
  let logs = Promise.resolve();
  const call = (name, ...args) => {
    if (name !== "log") return send(name, encode(args)).then(decode);
    logs = logs.then(() => send("log", args)).catch(() => {});
  };

  const AsyncFunction = (async () => {}).constructor;
  return async (script, input) => {
    const scope = {
      ...(__SCOPE__)(call, __GLOBALS__),
      fetch: (...args) => fetch(...args),
      setTimeout,
      clearTimeout,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      ...extra,
    };
    let result;
    try {
      const run = new AsyncFunction(...Object.keys(scope), "input", script);
      result = { output: encode(await run(...Object.values(scope), input)) };
    } catch (error) {
      result = { error: error instanceof Error ? error.message : String(error) };
    }
    await logs;
    // The server keeps only the first result, so retrying is safe.
    for (let attempt = 1; ; attempt++) {
      try {
        return await send("result", [result]);
      } catch (error) {
        if (attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  };
}
