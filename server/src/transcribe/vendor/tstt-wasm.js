// tstt WebAssembly library binding: no dependencies, runs in a browser (Worker or page) and in Node.
//
//   import { pickVariant, TsttWasm } from "./tstt-wasm.js";
//   const eng = await TsttWasm.create(wasmBytes);       // web/wasm/tstt-lib-{simd128,relaxed}.wasm (wasm/build.sh)
//   eng.load(modelBytes);                               // a .tstt file (Uint8Array / ArrayBuffer)
//   const text = eng.transcribe(float32Samples16k);     // same text as the native engine, byte for byte
//
// Threads: the "-mt" builds (tstt-lib-{simd128,relaxed}-mt.wasm, wasm32-wasip1-threads) import a shared memory and
// spawn threads through the wasi-threads import "thread-spawn". Pass {threads: n, newWorker} to create(): it starts
// n-1 workers (tstt-thread.js) up front, each with the same module and memory, so that thread-spawn (called inside
// tstt_set_threads, synchronously) only has to post a message to a worker that is already waiting. Shared memory
// needs a cross-origin isolated page (SharedArrayBuffer). Transcripts are bit-identical for any thread count.
//
// The module is a WASI preview-1 "reactor" (no main). The engine only needs a few WASI calls at run time (stderr for
// error messages, the clock for its profiler), so this file provides a minimal shim instead of a full WASI runtime:
// stdout/stderr go to console, there is no file system (fd_prestat_get says "no preopens"), and every other call
// returns ENOSYS.

const ESUCCESS = 0, EBADF = 8, ENOSYS = 52;
// Memory limits of the -mt builds (must equal wasm/build.sh: --initial-memory=33554432 --max-memory=1073741824)
export const MT_PAGES = { initial: 512, maximum: 16384 };

// Can this context run the -mt builds? Shared WebAssembly memory needs SharedArrayBuffer, which browsers expose only
// on cross-origin isolated pages (COOP + COEP headers; on GitHub Pages the service worker adds them, see sw.js).
export function canThread() {
  if (typeof SharedArrayBuffer === "undefined") return false;
  if (typeof crossOriginIsolated !== "undefined" && !crossOriginIsolated) return false;
  try { return new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer instanceof SharedArrayBuffer; }
  catch (_) { return false; }
}

// A copy that is never shared: TextDecoder and crypto.getRandomValues reject views of a SharedArrayBuffer.
const SAB = typeof SharedArrayBuffer !== "undefined" ? SharedArrayBuffer : null; // absent on non-isolated pages
const unshared = (mem, p, len) => (SAB && mem instanceof SAB ? new Uint8Array(mem, p, len).slice()
  : new Uint8Array(mem, p, len));

// The WASI preview-1 calls the engine makes, for one instance. getMem() returns the current memory.buffer (re-read
// on every call: memory.grow replaces it). Used by TsttWasm and by the thread workers (tstt-thread.js).
export function wasiShim(getMem, log) {
  let lineBuf = "";
  const dv = () => new DataView(getMem());
  const flush = (s) => {
    lineBuf += s;
    let i;
    while ((i = lineBuf.indexOf("\n")) >= 0) { log(lineBuf.slice(0, i)); lineBuf = lineBuf.slice(i + 1); }
  };
  const td = new TextDecoder();
  return {
    fd_write: (fd, iovs, iovsLen, nwritten) => {
      const d = dv();
      let n = 0, s = "";
      for (let i = 0; i < iovsLen; i++) {
        const p = d.getUint32(iovs + 8 * i, true), len = d.getUint32(iovs + 8 * i + 4, true);
        s += td.decode(unshared(getMem(), p, len));
        n += len;
      }
      if (fd === 1 || fd === 2) flush(s);
      dv().setUint32(nwritten, n, true);
      return fd === 1 || fd === 2 ? ESUCCESS : EBADF;
    },
    fd_fdstat_get: (fd, buf) => {
      if (fd > 2) return EBADF;
      const d = dv();
      for (let i = 0; i < 24; i++) d.setUint8(buf + i, 0);
      d.setUint8(buf, 2); // filetype: character device
      return ESUCCESS;
    },
    fd_prestat_get: () => EBADF,       // no preopened directories
    fd_close: () => ESUCCESS,
    fd_seek: () => ENOSYS,
    clock_time_get: (id, precision, out) => {
      const ns = id === 0 ? BigInt(Date.now()) * 1000000n
        : BigInt(Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) * 1e6));
      dv().setBigUint64(out, ns, true);
      return ESUCCESS;
    },
    random_get: (buf, len) => {
      const r = crypto.getRandomValues(new Uint8Array(len));
      new Uint8Array(getMem(), buf, len).set(r);
      return ESUCCESS;
    },
    args_sizes_get: (argc, argvBufSize) => { const d = dv(); d.setUint32(argc, 0, true); d.setUint32(argvBufSize, 0, true); return ESUCCESS; },
    environ_sizes_get: (n, size) => { const d = dv(); d.setUint32(n, 0, true); d.setUint32(size, 0, true); return ESUCCESS; },
    args_get: () => ESUCCESS,
    environ_get: () => ESUCCESS,
    sched_yield: () => ESUCCESS,
    proc_exit: (code) => { throw new Error(`tstt wasm: proc_exit(${code})`); },
  };
}

// Import object for an instance of `mod`: the WASI shim, ENOSYS for anything else, plus `extra` (memory, thread-spawn).
export function importsFor(mod, wasi, extra = {}) {
  const imports = {};
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (imp.kind !== "function") continue;
    (imports[imp.module] ||= {})[imp.name] = (extra[imp.module] && extra[imp.module][imp.name]) || wasi[imp.name]
      || (() => ENOSYS);
  }
  for (const [m, o] of Object.entries(extra)) for (const [k, v] of Object.entries(o)) (imports[m] ||= {})[k] = v;
  return imports;
}


// (func (result v128) (i32x4.relaxed_dot_i8x16_i7x16_add_s (v128.const 0) (v128.const 0) (v128.const 0)))
export function hasRelaxedSimd() {
  const body = [0x00, 0xfd, 0x0c, ...Array(16).fill(0), 0xfd, 0x0c, ...Array(16).fill(0), 0xfd, 0x0c,
    ...Array(16).fill(0), 0xfd, 0x93, 0x02, 0x0b];
  const code = [0x01, body.length, ...body];
  return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 0x60, 0, 1, 0x7b, 3, 2, 1, 0, 10,
    code.length, ...code]));
}
// (func (result v128) (v128.const 0))
export function hasSimd128() {
  return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 0x60, 0, 1, 0x7b, 3, 2, 1, 0, 10,
    22, 1, 20, 0, 0xfd, 0x0c, ...Array(16).fill(0), 0x0b]));
}
// "relaxed" when the engine validates relaxed SIMD (Chrome 114+, Firefox 145+; not Safari), else "simd128", else
// null (no SIMD: not supported). A module with an unknown instruction does not validate at all, so the choice has to
// be made before loading. Relaxed SIMD was ~2x faster on arm64 V8 and ~5% slower on x86 V8 in Node (docs/WASM.md);
// browsers do not expose the CPU, so the page uses relaxed whenever it validates and lets ?variant= override it.
export function pickVariant() {
  if (hasRelaxedSimd()) return "relaxed";
  return hasSimd128() ? "simd128" : null;
}

export class TsttWasm {
  // opts: {log, threads, newWorker}. threads > 1 needs an -mt build and newWorker() -> a worker running
  // tstt-thread.js (browser: new Worker(url, {type: "module"}); Node: see web/tests/wasm_lib_run.mjs).
  static async create(wasmBytes, opts = {}) {
    if (typeof opts === "function") opts = { log: opts };
    const self = new TsttWasm();
    self.log = opts.log || ((s) => console.warn(s));
    const mod = wasmBytes instanceof WebAssembly.Module ? wasmBytes : await WebAssembly.compile(wasmBytes);
    self.mod = mod;
    self.shared = WebAssembly.Module.imports(mod).some((i) => i.kind === "memory");
    self.workers = [];  // started, waiting for a thread to run
    self.running = [];  // running a thread
    self.nextTid = 1;
    self.newWorker = opts.newWorker || null;
    const extra = {};
    if (self.shared) {
      self.memory = new WebAssembly.Memory({ ...MT_PAGES, shared: true });
      extra.env = { memory: self.memory };
      extra.wasi = { "thread-spawn": (arg) => self._spawn(arg) };
    }
    self.wantThreads = Math.max(1, opts.threads || 1);
    if (self.wantThreads > 1 && !self.shared) self.wantThreads = 1; // single-threaded build
    self.inst = await WebAssembly.instantiate(mod, importsFor(mod, wasiShim(() => self._mem(), self.log), extra));
    self.x = self.inst.exports;
    self.x._initialize(); // reactor: run the C library's constructors once
    self.model = 0;
    self.modelBuf = 0;
    self.outCap = 1 << 16;
    self.outPtr = self.x.malloc(self.outCap);
    self.audioPtr = 0;
    self.audioCap = 0;
    return self;
  }

  _mem() { return this.x ? this.x.memory.buffer : this.memory.buffer; } // re-read after every call: memory.grow

  // Start n workers that instantiate the module on the shared memory and wait. thread-spawn must answer at once
  // (it runs inside pthread_create), and a new worker cannot start while its creator is busy, so they are started
  // before tstt_set_threads.
  async _startWorkers(n) {
    if (!this.newWorker) throw new Error("threads need opts.newWorker");
    const ws = [];
    for (let i = 0; i < n; i++) {
      const w = this.newWorker();
      ws.push(new Promise((resolve, reject) => {
        setTimeout(() => reject(new Error("thread worker did not start")), 15000);
        w.onmessage = (e) => {
          const m = e.data;
          if (m.type === "ready") resolve(w);
          else if (m.type === "log") this.log(m.text);
          else if (m.type === "error") { this.log("tstt thread: " + m.message); reject(new Error(m.message)); }
          else if (m.type === "exit") { this.running = this.running.filter((x) => x !== w); w.terminate(); }
        };
        w.onerror = (e) => reject(new Error((e && e.message) || "thread worker failed"));
        w.postMessage({ type: "init", module: this.mod, memory: this.memory });
      }));
    }
    this.workers.push(...await Promise.all(ws));
  }

  _spawn(arg) {
    const w = this.workers.shift();
    if (!w) return -6; // -EAGAIN: no worker ready (pthread_create fails; tstt runs with fewer threads)
    const tid = this.nextTid++;
    this.running.push(w);
    w.postMessage({ type: "start", tid, arg });
    return tid;
  }

  // Number of threads in use (1 for the single-threaded builds).
  threads() { return this.model ? this.x.tstt_get_threads(this.model) : 1; }

  // Load, then start the thread workers (async) and tstt_set_threads(opts.threads).
  async loadAsync(bytes, flags = 0) {
    this.load(bytes, flags);
    await this.setThreads(this.wantThreads);
    return this.info();
  }

  async setThreads(n) {
    if (!this.model || !this.shared) return 1;
    n = Math.max(1, n | 0);
    if (n > 1 && this.workers.length < n - 1) await this._startWorkers(n - 1 - this.workers.length);
    return this.x.tstt_set_threads(this.model, n);
  }

  // Streaming load: reserve(size) -> a 64-byte aligned heap buffer (tstt_load_from_memory_ex keeps using it); fill it
  // with write(r, offset, bytes) (e.g. chunk by chunk while downloading); then loadReserved(r) replaces the current
  // model, or discard(r). The current model stays usable until loadReserved.
  reserve(size) {
    const raw = this.x.malloc(size + 64);
    if (!raw) throw new Error("out of memory for the model");
    return { raw, ptr: (raw + 63) & ~63, size };
  }
  write(r, offset, bytes) {
    if (offset + bytes.length > r.size) throw new Error("model larger than announced");
    new Uint8Array(this._mem(), r.ptr + offset, bytes.length).set(bytes);
  }
  discard(r) { if (r && r.raw) { this.x.free(r.raw); r.raw = 0; } }
  loadReserved(r, flags = 0) {
    this.unload();
    const m = this.x.tstt_load_from_memory_ex(r.ptr, r.size, flags);
    if (!m) { this.discard(r); throw new Error("not a valid .tstt model file"); }
    this.model = m;
    this.modelBuf = r.raw;
    return this.info();
  }

  // Copy the model into a 64-byte aligned heap buffer and load it.
  load(bytes, flags = 0) {
    const src = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const r = this.reserve(src.length);
    this.write(r, 0, src);
    return this.loadReserved(r, flags);
  }

  _str(p, e) { return new TextDecoder().decode(unshared(this._mem(), p, e - p)); }

  info() {
    if (!this.model) return "";
    const p = this.x.tstt_info(this.model), u8 = new Uint8Array(this._mem());
    let e = p;
    while (u8[e]) e++;
    return this._str(p, e);
  }

  // Heap use: {heap: wasm memory bytes, arena, pos_cache} (the model keeps the arena between utterances).
  memory_bytes() {
    const r = { heap: this._mem().byteLength, arena: 0, pos_cache: 0 };
    if (this.model) {
      const p = this.x.malloc(16);
      this.x.tstt_session_bytes(this.model, p, p + 4, p + 8);
      const d = new DataView(this._mem());
      r.arena = d.getUint32(p, true); r.pos_cache = d.getUint32(p + 4, true);
      this.x.free(p);
    }
    return r;
  }

  transcribe(samples) {
    if (!this.model) throw new Error("no model loaded");
    const n = samples.length;
    if (n > this.audioCap) {
      if (this.audioPtr) this.x.free(this.audioPtr);
      this.audioCap = Math.max(n, 16000 * 30);
      this.audioPtr = this.x.malloc(this.audioCap * 4);
      if (!this.audioPtr) { this.audioCap = 0; throw new Error("out of memory for the audio"); }
    }
    new Float32Array(this._mem(), this.audioPtr, n).set(samples);
    const len = this.x.tstt_transcribe(this.model, this.audioPtr, n, this.outPtr, this.outCap);
    if (len < 0) throw new Error("tstt_transcribe failed (NaN/Inf input, too long, or out of memory)");
    return this._str(this.outPtr, this.outPtr + len);
  }

  unload() {
    if (this.model) { this.x.tstt_free(this.model); this.model = 0; } // joins the model's threads
    if (this.modelBuf) { this.x.free(this.modelBuf); this.modelBuf = 0; }
  }

  // Free everything; terminates the thread workers. The instance cannot be used afterwards.
  destroy() {
    this.unload();
    for (const w of [...this.workers, ...this.running]) w.terminate();
    this.workers = []; this.running = [];
  }
}
