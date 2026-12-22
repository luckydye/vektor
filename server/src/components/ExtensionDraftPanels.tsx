import { For } from "solid-js";
import { useExtensionDrafts } from "#composeables/useExtensionDrafts.ts";
import { ExtensionDraftPanel } from "./ExtensionDraftPanel.tsx";

interface Props {
  documentId: string | null;
}

export function ExtensionDraftPanels(props: Props) {
  const drafts = useExtensionDrafts();
  return (
    <For each={drafts().map((draft) => draft.id)}>
      {(id) => (
        <ExtensionDraftPanel
          extensionId={id}
          name={drafts().find((draft) => draft.id === id)?.name ?? id}
          createdBy={drafts().find((draft) => draft.id === id)?.createdBy ?? null}
          documentId={props.documentId}
        />
      )}
    </For>
  );
}
