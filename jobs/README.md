# vektor-jobs

Runs jobs and workflows written in JavaScript. It has no idea what a space, a
document or a user is: the program using it supplies the scripts, the functions
they may call, and somewhere to keep the outcome. The Vektor server is one such
program, through a Node addon (`server/native/exec`); `examples/own_host.rs` is
another, and runs as a test.

```rust
let engine = Engine::new(EngineOptions {
    globals: "(call) => ({ pantry: () => call('pantry') })".into(),
    ..EngineOptions::default()
});
let job = Job::new("return { eggs: (await pantry()).eggs };", inputs, Arc::new(Kitchen));
let outputs = engine.run(job, &Control::default()).await?;
```

## What it does

- **Sandbox.** Each script runs in its own Boa VM on its own thread, without
  Node, network or disk. It reads `input` and returns its outputs or calls
  `output()`.
- **Built-in functions.** `sleep`, timers, `hash`, `hmac`, `zip`, a private
  `scratch` directory, and `exec` for the tools named in `EngineOptions::tools`.
- **Queue.** At most `max_concurrent_jobs` jobs at once; the rest wait. Workflow
  scripts do not count, as they mostly wait for their jobs.
- **Limits.** A run that stays silent for longer than its timeout ends, and
  `Control::cancel` ends one early, letting the script's `finally` blocks run.
- **Workflows.** A script that calls `runJob(package, job, inputs)`. The outputs
  of finished steps come back in `Outcome::steps`; pass them as
  `Workflow::resume` and a later run skips those steps.
- **Runners.** With `Placement::Remote` the script goes to another machine, which
  calls back for everything it needs; hand those calls to `Engine::answer`. The
  protocol is in `docs/runners.md`.

## What the host does

- `Host`: answers every other function (`fetch` included, so the host decides
  what is reachable), receives log lines, and can store outputs in `publish`.
- `Jobs`: finds the script behind `runJob`.
- `Runner`: delivers a request to another machine.
- `EngineOptions::globals`: names the host's functions for scripts.

Storing runs, logs, schedules and results, and deciding who may start what, is
the host's as well. In Vektor the first is `core/`, the second the server.

`cargo test` runs whole scripts through the public API (`tests/engine.rs`), and
the VM's own tests.
