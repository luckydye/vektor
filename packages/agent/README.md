# @vektorapp/agent

Runs an AI agent: it asks a model, carries out the tools the model calls and
repeats until there is an answer. It has no idea what a space, a document or a
chat is: the program using it supplies the tools, the instructions and a place
to keep the conversation. The Vektor server is one such program
(`server/src/agent`); `example/pantry.ts` is another, and runs as a test.

```ts
const agent = createAgent({ provider, instructions, tools, fetch, reserveTokens, workspace });
const session = await agent.session({ snapshot });
const { content, messages } = await session.prompt(history, { signal, onEvent, onStep });
```

## What it does

- **Models.** Anthropic, OpenAI, OpenRouter, Hetzner, Cloudflare, OpenCode, Ollama and
  accounts a user connected, streamed, and asked again while they are unreachable.
  `proxyChatCompletion` serves the same providers as an OpenAI-shaped endpoint.
- **Tools.** Objects with a name, a description, a JSON schema and `run`. A tool
  can return an image, throw `ToolFailure`, end the turn with
  `context.endTurn(text)`, or have `stream` instead of `run` to work on its
  arguments while the model is still writing them.
- **Workspace.** A bash and a script VM (`bashTool`, `javascriptTool`) that share
  files in memory. The host adds commands and functions of its own.
- **Snapshots.** `session.workspace.takeSnapshot()` returns the files, directory
  and variables as opaque bytes, or null when nothing changed.
- **Sub-agents.** With `subagents` set, the model can start agents that work in
  parallel, message each other and report back.

- **ACP.** `@vektorapp/agent/acp` translates between a turn's events and the Agent
  Client Protocol, and has both ends of it over HTTP: `acpStreamResponse` and
  `acpHttpClient`. `@vektorapp/agent/acp/process` runs other ACP agents, such as
  OpenCode, as processes and answers their permission requests from a policy.
  What the protocol has no update for goes out as a notification with the host's
  prefix, such as `vektor/screen`.

## How a turn runs

A turn is a list of steps; the first one that applies runs, until one finishes
the turn. Built in are: answer tool calls, retry an empty reply, finish after a
reply, read messages from sub-agents, ask the model. Steps decide from the
conversation alone, so a turn that was cut off goes on from its last stored
message: pass the messages `onStep` reported, without a new question. `steps`
puts the host's own in front.

## What the host does

- `fetch` and `workspace.fetch`: reach the provider and the web, so the host
  decides what is allowed.
- `reserveTokens`: counts or refuses usage before each request.
- `workspace.javascript.run`: runs a script in a sandbox. Vektor's is the one from
  `jobs/`.
- Storing messages and snapshots, and deciding who may talk to the agent. In
  Vektor the first is `core/`, the second the server.

`bun run test` talks to a fake model server through the public API
(`test/agent.spec.ts`), and to a fake ACP agent (`test/acp.spec.ts`).
