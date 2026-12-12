import { Match, Switch } from "solid-js";
import type { DocumentSyncStatus } from "#api/syncStatus.ts";
import { useTranslation } from "#composeables/useTranslation.ts";

function Pill(props: {
  tone: "quiet" | "warning" | "danger";
  label: string;
  detail: string;
}) {
  return (
    <span
      role="status"
      title={props.detail}
      class="flex h-7 items-center gap-1.5 rounded-full px-2.5 text-size-small whitespace-nowrap"
      classList={{
        "text-ink-subtle": props.tone === "quiet",
        "bg-warning-soft text-warning-text": props.tone === "warning",
        "bg-danger-soft text-danger-text": props.tone === "danger",
      }}
    >
      <span
        class="size-1.5 rounded-full bg-current"
        classList={{ "animate-pulse": props.tone === "quiet" }}
      />
      {props.label}
    </span>
  );
}

/** Shows only when edits have not reached the server yet. */
export function SyncStatusIndicator(props: { status: DocumentSyncStatus }) {
  const t = useTranslation();
  return (
    <Switch>
      <Match when={props.status.state === "saving"}>
        <Pill tone="quiet" label={t("Saving…")} detail={t("Saving…")} />
      </Match>
      <Match when={props.status.state === "offline" && props.status.reason === "offline"}>
        <Pill
          tone="warning"
          label={t("Offline")}
          detail={t("Changes are kept on this device and sync when you are back online.")}
        />
      </Match>
      <Match
        when={props.status.state === "offline" && props.status.reason === "signed-out"}
      >
        <Pill
          tone="warning"
          label={t("Signed out")}
          detail={t("Changes are kept on this device and sync after you sign in again.")}
        />
      </Match>
      <Match when={props.status.state === "rejected" && props.status}>
        {(status) => (
          <Pill
            tone="danger"
            label={t("Not saved")}
            detail={`${status().message}. ${t("Changes are kept on this device.")}`}
          />
        )}
      </Match>
    </Switch>
  );
}
