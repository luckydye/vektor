import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  Show,
} from "solid-js";
import type { ChatSession } from "#api/client.ts";
import type { BotDraft } from "#composeables/useBotChannels.ts";
import type { RunnerTarget } from "#runners/contract.ts";
import { targetFacts } from "#runners/targets.ts";
import { BotAvatar } from "./AIChatMessages.tsx";
import { Dialog } from "./Dialog.tsx";
import { DialogFooter } from "./DialogFooter.tsx";

interface Props {
  show: boolean;
  onUpdateShow: (value: boolean) => void;
  bot?: ChatSession;
  targets: RunnerTarget[];
  onSave: (draft: BotDraft) => Promise<void>;
}

const NO_RUNNER = "";
const targetValue = (node: string | null, agent: string | null) =>
  node ? `${node}\u0000${agent ?? ""}` : NO_RUNNER;

type TargetOption = { value: string; label: string; facts: string[] };

export function BotEditorDialog(props: Props) {
  const id = `bot-editor-${createUniqueId()}`;
  const [title, setTitle] = createSignal("");
  const [avatar, setAvatar] = createSignal("");
  const [rolePrompt, setRolePrompt] = createSignal("");
  const [visibility, setVisibility] = createSignal<"space" | "private">("space");
  const [target, setTarget] = createSignal(NO_RUNNER);
  const [formError, setFormError] = createSignal("");
  const [pending, setPending] = createSignal(false);

  const isNew = () => !props.bot;
  const node = () => (target() === NO_RUNNER ? null : target().split("\u0000")[0]);
  const nodeAgent = () => (target() === NO_RUNNER ? null : target().split("\u0000")[1]);
  const factsOf = (name: string | null) => {
    const found = props.targets.find((candidate) => candidate.name === name);
    return found ? targetFacts(found) : [];
  };
  const targets = createMemo((): TargetOption[] => {
    if (props.bot) {
      return [
        {
          value: targetValue(props.bot.node, props.bot.nodeAgent),
          label: props.bot.node
            ? `${props.bot.nodeAgent} on ${props.bot.node}`
            : "None",
          facts: factsOf(props.bot.node),
        },
      ];
    }
    return [
      { value: NO_RUNNER, label: "None", facts: [] },
      ...props.targets.flatMap((candidate) =>
        candidate.agents.map((agent) => ({
          value: targetValue(candidate.name, agent),
          label: `${agent} on ${candidate.name}${candidate.os ? ` · ${candidate.os}` : ""}`,
          facts: targetFacts(candidate),
        })),
      ),
    ];
  });
  const selectedTarget = createMemo(() =>
    targets().find((option) => option.value === target()),
  );

  createEffect(
    on(
      () => props.show,
      (show) => {
        if (!show) return;
        const bot = props.bot; // solid-reactivity-ok: seeds the draft each time the dialog opens
        setTitle(bot?.title ?? "");
        setAvatar(bot?.avatar ?? "");
        setRolePrompt(bot?.rolePrompt ?? "");
        setVisibility(bot?.visibility ?? "space");
        setTarget(targetValue(bot?.node ?? null, bot?.nodeAgent ?? null));
        setFormError("");
      },
    ),
  );

  function chooseTarget(value: string) {
    setTarget(value);
  }

  async function handleSubmit(event: Event) {
    event.preventDefault();
    if (pending()) return;
    if (!title().trim()) return setFormError("Give the bot a name");
    setPending(true);
    setFormError("");
    try {
      await props.onSave({
        title: title().trim(),
        avatar: avatar().trim(),
        rolePrompt: rolePrompt().trim(),
        visibility: visibility(),
        node: node(),
        nodeAgent: nodeAgent(),
      });
      props.onUpdateShow(false);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Failed to save the bot");
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      show={props.show}
      title={isNew() ? "New bot" : "Edit bot"}
      closeOnBackdrop={!pending()}
      onUpdateShow={(value) => {
        if (!value) props.onUpdateShow(false);
      }}
      footer={
        <DialogFooter
          form={`${id}-form`}
          confirmLabel={isNew() ? "Create" : "Update"}
          pendingLabel="Saving..."
          pending={pending()}
          onCancel={() => props.onUpdateShow(false)}
        />
      }
    >
      <form id={`${id}-form`} onSubmit={handleSubmit} class="space-y-5">
        <div>
          <label for={`${id}-name`} class="form-label">
            Name
          </label>
          <div class="flex gap-2">
            {}
            <label class="relative flex-none" title="Icon (emoji or text)">
              <Show when={!avatar()}>
                <BotAvatar
                  avatar={null}
                  class="pointer-events-none absolute inset-1.5 rounded-md"
                />
              </Show>
              <input
                aria-label="Icon"
                value={avatar()}
                onInput={(event) => setAvatar(event.currentTarget.value)}
                type="text"
                maxlength="8"
                class="form-control h-full w-11 px-0 text-center"
              />
            </label>
            <input
              id={`${id}-name`}
              type="text"
              required
              value={title()}
              placeholder="Bot name"
              class="form-control"
              onInput={(event) => setTitle(event.currentTarget.value)}
            />
          </div>
        </div>

        <div>
          <label for={`${id}-role`} class="form-label">
            Role
          </label>
          <textarea
            id={`${id}-role`}
            rows={4}
            value={rolePrompt()}
            placeholder="What the bot does and how it answers"
            class="form-control resize-y"
            onInput={(event) => setRolePrompt(event.currentTarget.value)}
          />
          <p class="form-hint">Leave empty for a general assistant.</p>
        </div>

        <div>
          <div class="grid grid-cols-2 gap-3">
            <div>
              <label for={`${id}-target`} class="form-label">
                Runner agent
              </label>
              <select
                id={`${id}-target`}
                class="form-control"
                value={target()}
                disabled={!isNew()}
                onChange={(event) => chooseTarget(event.currentTarget.value)}
              >
                <For each={targets()}>
                  {(option) => <option value={option.value}>{option.label}</option>}
                </For>
              </select>
            </div>
            <div>
              <label for={`${id}-visibility`} class="form-label">
                Visibility
              </label>
              <select
                id={`${id}-visibility`}
                class="form-control"
                value={visibility()}
                onChange={(event) =>
                  setVisibility(event.currentTarget.value as "space" | "private")
                }
              >
                <option value="space">Shared</option>
                <option value="private">Private</option>
              </select>
            </div>
          </div>
          <p class="form-hint">
            <Show
              when={node()}
              fallback={
                visibility() === "space"
                  ? "Everyone in the space can see and use this chat."
                  : "Only you can see and use this chat."
              }
            >
              {selectedTarget()?.facts.join(" · ")}
              {selectedTarget()?.facts.length ? ". " : ""}
              {visibility() === "space"
                ? `Everyone in the space can have the bot run tasks on ${node()}.`
                : `Only you can have the bot run tasks on ${node()}.`}{" "}
              A bot's runner agent is fixed once it exists.
            </Show>
          </p>
        </div>

        <Show when={formError()}>
          <p class="form-error">{formError()}</p>
        </Show>
      </form>
    </Dialog>
  );
}
