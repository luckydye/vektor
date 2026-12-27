import { Show } from "solid-js";
import type { ConnectStatus } from "#composeables/useChatConnections.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";

export function ConnectCard(props: {
  label: string;
  person: string;
  status: ConnectStatus;
  error: string | null;
  onConnect: () => void;
}) {
  const hint = () => {
    switch (props.status) {
      case "open":
        return "The bot uses it only for what you ask, and continues once you are back.";
      case "waiting":
        return "Finish in the other tab, then come back here.";
      case "connected":
        return "The bot can use it for what you ask.";
      case "other":
        return `Only ${props.person} can connect this account.`;
    }
  };

  return (
    <div class="my-1.5 overflow-hidden rounded-panel border border-line bg-surface shadow-xs">
      <div class="flex flex-wrap items-center gap-3 p-3">
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-card bg-accent-soft text-accent-text">
          <Icon class="h-4 w-4" name="link" />
        </span>
        <div class="min-w-0 flex-1">
          <p class="break-words font-semibold text-ink text-ui-sm">
            {props.status === "other"
              ? `${props.label} account of ${props.person}`
              : `Your ${props.label} account`}
          </p>
          <p class="mt-0.5 text-ink-subtle text-ui-xs">{hint()}</p>
        </div>
        <Show when={props.status === "connected"}>
          <span class="rounded-full bg-success-soft px-2 py-0.5 font-medium text-success-text text-ui-xs dark:text-success">
            Connected
          </span>
        </Show>
        <Show when={props.status === "open" || props.status === "waiting"}>
          <Button
            size="small"
            variant={props.status === "waiting" ? "outline" : undefined}
            text={props.status === "waiting" ? "Open again" : `Connect ${props.label}`}
            onClick={() => props.onConnect()}
          />
        </Show>
      </div>
      <Show when={props.error}>
        <p
          role="alert"
          class="border-line border-t px-3 py-2 text-danger-text text-ui-sm"
        >
          {props.error}
        </p>
      </Show>
    </div>
  );
}
