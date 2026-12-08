# Vendored dependencies

## tstt-wasm.js

The WebAssembly binding from [spelabs-ai/tstt](https://github.com/spelabs-ai/tstt),
taken verbatim at commit `db11cbe` (v0.2.0, 2026-12-07) and licensed MIT; see
the upstream `LICENSE`. It is vendored rather than depended on because tstt is
not published to npm, and the file is small and dependency-free.

The worker (`../tstt.worker.ts`) uses only its single-threaded path: the
`-mt` build needs `SharedArrayBuffer`, i.e. COOP/COEP headers, which would
break OAuth popups. Update this file by copying `web/tstt-wasm.js` from a newer
tstt checkout; `../tstt.worker.ts` is the only caller.
