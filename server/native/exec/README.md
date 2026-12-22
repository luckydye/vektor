# native/exec

Rust N-API addon that gives the Vektor server the job library in [`jobs/`](../../../jobs).

- `JobEngine` runs jobs and workflows. JavaScript passes two callbacks per run: one answers what
  the engine asks (`call`, `publish`, `send`, `resolve`), one hears what happens (`log`,
  `released`, `ended`).
- `vmCreate`/`vmResolve`/`vmReject`/`vmDestroy` expose a bare sandbox, for the agent's code tool.
- `evalJsSync` is the synchronous context behind the `js-exec` CLI.

Nothing here decides what a job may do: Vektor's own functions are in
`server/src/jobs/runtime/capabilities.ts`, their names for scripts in `server/src/jobs/globals.ts`.

```sh
bun i
bun run build
```

The build writes `exec-<platform>-<arch>.node` and a static loader under
`server/src/exec/native/`. Bun embeds that loader and addon in compiled binaries.
