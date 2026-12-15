import { createSignal, For, Show } from "solid-js";
import type { NodeSummary } from "#agent/nodes/protocol.ts";
import type { RunnerSummary } from "#api/client.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";

interface Props {
  nodes: NodeSummary[] | undefined;
  runners: RunnerSummary[] | undefined;
  onAdd(name: string, url: string): Promise<string>;
  onDescribe(runnerId: string): Promise<void>;
  onRemove(runnerId: string): Promise<void>;
}

function offers(runner: RunnerSummary): string {
  const { agents } = runner.description;
  return agents.length ? `jobs · agents: ${agents.join(", ")}` : "jobs";
}

const inputClass =
  "focus-ring h-9 w-full rounded-control border border-line bg-surface-sunken px-3 text-ink text-ui-lg";

export function SpaceRunners(props: Props) {
  const [name, setName] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [secret, setSecret] = createSignal<string | null>(null);

  async function add() {
    setError(null);
    try {
      setSecret(await props.onAdd(name().trim(), url().trim()));
      setName("");
      setUrl("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add the runner");
    }
  }

  async function describe(runner: RunnerSummary) {
    setError(null);
    try {
      await props.onDescribe(runner.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to check the runner");
    }
  }

  async function remove(runner: RunnerSummary) {
    if (!(await confirmDialog(`Remove the runner "${runner.name}"?`))) return;
    await props.onRemove(runner.id);
  }

  return (
    <div class="space-y-3">
      <Show when={props.nodes?.length || props.runners?.length}>
        <ul class="divide-line divide-y">
          <For each={props.nodes}>
            {(node) => (
              <li class="flex items-center justify-between gap-4 py-3.5 first:pt-0">
                <div class="min-w-0">
                  <p class="truncate font-medium text-ink text-ui-lg">
                    {node.name}
                  </p>
                  <p class="truncate text-ink-subtle text-ui-sm">
                    Node · {node.os} · {node.workdir}
                  </p>
                  <p class="truncate text-ink-subtle text-ui-sm">
                    {node.shared ? "jobs for the whole space" : "jobs"} · agents:{" "}
                    {node.adapters.join(", ")} · up to {node.maxSessions} sessions
                  </p>
                </div>
              </li>
            )}
          </For>
          <For each={props.runners}>
            {(runner) => (
              <li class="flex items-center justify-between gap-4 py-3.5">
                <div class="min-w-0">
                  <p class="truncate font-medium text-ink text-ui-lg">
                    {runner.name}
                  </p>
                  <p class="truncate text-ink-subtle text-ui-sm">{runner.url}</p>
                  <p class="truncate text-ink-subtle text-ui-sm">
                    {offers(runner)}
                  </p>
                </div>
                <div class="flex shrink-0 gap-3">
                  <button
                    type="button"
                    onClick={() => void describe(runner)}
                    class="button-link text-ui-sm"
                  >
                    Check
                  </button>
                  <button
                    type="button"
                    onClick={() => void remove(runner)}
                    class="button-link button-link-danger text-ui-sm"
                  >
                    Remove
                  </button>
                </div>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={secret()}>
        {(value) => (
          <div class="rounded-control border border-info-line bg-info-soft p-3 text-ui-sm">
            <p class="mb-1 text-info-text">
              The runner's secret, sent as <code>Authorization: Bearer …</code>. It is not
              shown again. Once the runner has it, Check asks what it offers.
            </p>
            <code class="block break-all font-mono text-ink">{value()}</code>
          </div>
        )}
      </Show>

      <Show when={error()}>
        <p class="text-danger-text text-ui-sm">{error()}</p>
      </Show>

      <p class="text-ink-subtle text-ui-sm">
        A node is a device running <code>vektor node</code>, logged in to this space with{" "}
        <code>vektor login</code>. A runner is an HTTP endpoint you add here.
      </p>

      <form
        class="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <input
          aria-label="Runner name"
          value={name()}
          onInput={(e) => setName(e.currentTarget.value)}
          required
          placeholder="Name"
          class={`${inputClass} max-w-[12rem]`}
        />
        <input
          aria-label="Runner URL"
          value={url()}
          onInput={(e) => setUrl(e.currentTarget.value)}
          required
          type="url"
          placeholder="https://runner.example.com/job"
          class={`${inputClass} min-w-[16rem] flex-1`}
        />
        <button type="submit" class="button-link text-ui-sm">
          + Add runner
        </button>
      </form>
    </div>
  );
}
