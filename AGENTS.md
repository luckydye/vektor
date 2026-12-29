## Tech Stack

- **Runtime:** Bun
- **Frontend:** SolidJS (`@solidjs/router`) server-rendered by Hono, built with Vite, + Tailwind CSS v4
- **Editor:** Tiptap (ProseMirror-based)
- **Canvas:** own WebGL2 renderer (`packages/canvas`)
- **Spreadsheets:** IronCalc (wasm)
- **Collaboration:** Yjs + y-prosemirror
- **Backend:** Hono (API routes), better-auth (auth)
- **Database:** Drizzle ORM (SQLite via libsql)
- **Native modules:** Rust → `.node` via napi-rs (`server/native/`: image processing, PDF, JS runtime, core bindings)
- **Tests:** Vitest (`server` + `frontend` projects, happy-dom), Playwright (e2e)
- **Linter/formatter:** Biome and TypeScript
- **Package manager:** Bun (monorepo workspace: `server/`)

## Repo Layout

- `server/` — the app (Solid SSR frontend in `src/web` + Hono API), compiled into the single `vektor` binary
- `jobs/` — Rust library that runs jobs and workflows; knows nothing of Vektor, used through `server/native/exec`
- `desktop/` — native macOS app (Rust), the web UI in native webviews (`make app`)
- `mobile/` — native iOS/Android app (`make mobile-dev`, `make ios-sim`, `make android-run`)
- `packages/agent/` — TypeScript library that runs the AI agent (model loop, tools, shell); knows nothing of Vektor, used through `server/src/agent`
- `packages/identity/` — TypeScript library for sign-in, accounts and groups; knows nothing of Vektor, reached through `services.identity`
- `packages/canvas/` — TypeScript library with the canvas (document model, renderer, UI); Vektor's bindings are in `server/src/canvas`
- `packages/api/` — API client package
- `extensions/` — first-party extensions

## General Guidelines

- Default exports are bad, only use named exports.
- Prefer to separate UI rendering from data handling. Data and logic should be provided to a UI component, not computed inside the component.
- Do not worry about backwards compatibility, unless requested otherwise.
- ALWAYS mark backwards compatible code paths or deprecated functions as deprecated when encountered.
- Unless the code is committed, feel free to completely change or refactor it, without backwards compatibility concerns.
- Staging / unstaged is controlled by humans, do not worry about or modify it. Also do not run any git commands unless prompted to.
- Important: Before implementing a "fix" or adding a new feature, ALWAYS look for a reason not to write new code. It may already exist in a similar form in the codebase.
- NEVER just run tests and checks after doing something, I tell you when we are done and should check the code.

## Type checking

`make check` (tsc + biome for `server/`)

## Running Tests

- `make test` — every suite below, one after the other; stops at the first that fails
- `make test-crates` — Rust crates (`core`, `jobs`, `desktop/lfs`)
- `make test-agent` — `packages/agent`, against a fake model server
- `make test-api` — `packages/api`
- `make test-server` — server suite; each spec starts its own server from source. One file: `make test-server ARGS=test/jobs.spec.ts`
- `make test-frontend` — frontend component suite, no server needed
- `make test-e2e` — Playwright browser tests

Always run vitest as `bunx --bun vitest`, never `bun test` (only `packages/api` uses Bun's own runner).

## Logs

`make dev` starts the dev server (`bun --watch ./src/server.ts`, with Vite in middleware mode for the frontend) and writes its stdout/stderr to `dev.log` in the repo root while the process is running. Read that file to inspect logs.
