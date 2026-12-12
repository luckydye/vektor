import { type Accessor, createEffect, createSignal, on, onCleanup } from "solid-js";
import {
  type DocumentSyncStatus,
  documentSyncStatus,
  subscribeSyncStatus,
} from "#api/syncStatus.ts";

/** Edits normally persist within a second or two; only longer waits are worth showing. */
const SAVING_VISIBLE_AFTER_MS = 2_000;

export function useDocumentSyncStatus(
  spaceId: Accessor<string | undefined>,
  documentId: Accessor<string | undefined>,
): Accessor<DocumentSyncStatus> {
  const [status, setStatus] = createSignal<DocumentSyncStatus>({ state: "saved" });
  let savingTimer: ReturnType<typeof setTimeout> | null = null;

  function read(): DocumentSyncStatus {
    const space = spaceId();
    const document = documentId();
    return space && document ? documentSyncStatus(space, document) : { state: "saved" };
  }

  function update(): void {
    const next = read();
    if (next.state !== "saving") {
      if (savingTimer) clearTimeout(savingTimer);
      savingTimer = null;
      setStatus(next);
      return;
    }
    if (savingTimer || status().state === "saving") return;
    savingTimer = setTimeout(() => {
      savingTimer = null;
      setStatus(read());
    }, SAVING_VISIBLE_AFTER_MS);
  }

  const unsubscribe = subscribeSyncStatus(update);
  createEffect(on([spaceId, documentId], update));
  onCleanup(() => {
    unsubscribe();
    if (savingTimer) clearTimeout(savingTimer);
  });

  return status;
}
