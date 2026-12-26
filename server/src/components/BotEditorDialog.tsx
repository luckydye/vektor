import { createEffect, createSignal, createUniqueId, on, Show } from "solid-js";
import type { ChatSession } from "#api/client.ts";
import type { BotDraft } from "#composeables/useBotChannels.ts";
import { BotAvatar } from "./AIChatMessages.tsx";
import { Dialog } from "./Dialog.tsx";
import { DialogFooter } from "./DialogFooter.tsx";

interface Props {
  show: boolean;
  onUpdateShow: (value: boolean) => void;
  bot?: ChatSession;
  onSave: (draft: BotDraft) => Promise<void>;
}

export function BotEditorDialog(props: Props) {
  const id = `bot-editor-${createUniqueId()}`;
  const [title, setTitle] = createSignal("");
  const [avatar, setAvatar] = createSignal("");
  const [rolePrompt, setRolePrompt] = createSignal("");
  const [visibility, setVisibility] = createSignal<"space" | "private">("space");
  const [formError, setFormError] = createSignal("");
  const [pending, setPending] = createSignal(false);

  const isNew = () => !props.bot;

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
        setFormError("");
      },
    ),
  );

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
          <p class="form-hint">
            {visibility() === "space"
              ? "Everyone in the space can see and use this chat."
              : "Only you can see and use this chat."}
          </p>
        </div>

        <Show when={formError()}>
          <p class="form-error">{formError()}</p>
        </Show>
      </form>
    </Dialog>
  );
}
