import { createMemo, Show } from "solid-js";
import { api } from "#api/client.ts";
import { useQuery } from "#composeables/query.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { useToast } from "#composeables/useToast.ts";
import { Button } from "./Button.tsx";
import { DocumentGroupedList } from "./DocumentGroupedList.tsx";
import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";

interface Props {
  spaceId: string;
}

export function ArchivedDocuments(props: Props) {
  const {
    data: docs,
    isPending: isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: createMemo(() => ["archived_docs", props.spaceId]),
    queryFn: () =>
      api.documents.archived(props.spaceId, { limit: 500 }).then((r) => r.documents),
  });

  const { data: categories } = useQuery({
    queryKey: createMemo(() => ["categories", props.spaceId]),
    queryFn: () => api.categories.get(props.spaceId).then((r) => r.categories),
  });

  async function handleRestore(documentId: string) {
    try {
      await api.document.restore(props.spaceId, documentId);
      refetch();
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to restore document");
    }
  }

  async function handleDelete(documentId: string) {
    if (
      !(await confirmDialog("Permanently delete this document? This cannot be undone.", {
        tone: "danger",
      }))
    )
      return;
    try {
      await api.document.delete(props.spaceId, documentId);
      refetch();
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to delete document");
    }
  }

  async function handleBatchRestore(ids: Set<string>, deselectAll: () => void) {
    const count = ids.size;
    if (!(await confirmDialog(`Restore ${count} document${count !== 1 ? "s" : ""}?`)))
      return;
    try {
      for (const id of ids) await api.document.restore(props.spaceId, id);
      deselectAll();
      refetch();
    } catch (err) {
      useToast().error(
        err instanceof Error ? err.message : "Failed to restore documents",
      );
    }
  }

  async function handleBatchDelete(ids: Set<string>, deselectAll: () => void) {
    const count = ids.size;
    if (
      !(await confirmDialog(
        `Permanently delete ${count} document${count !== 1 ? "s" : ""}? This cannot be undone.`,
        { tone: "danger" },
      ))
    )
      return;
    try {
      for (const id of ids) await api.document.delete(props.spaceId, id);
      deselectAll();
      refetch();
    } catch (err) {
      useToast().error(err instanceof Error ? err.message : "Failed to delete documents");
    }
  }

  return (
    <div>
      <Show
        when={!isLoading()}
        fallback={
          <div class="flex flex-col items-center gap-3 py-12">
            <Icon class="h-6 w-6 animate-spin text-neutral-300" name="spinner" />
            <p class="text-neutral-400 text-size-small">Loading archived documents…</p>
          </div>
        }
      >
        <Show
          when={!error()}
          fallback={
            <div class="py-8 text-center">
              <p class="text-red-600 text-size-small">
                {error()?.message ?? "Failed to load archived documents"}
              </p>
            </div>
          }
        >
          <DocumentGroupedList
            items={docs() ?? []}
            categories={categories()}
            emptyText="No archived documents"
            batchActions={(selectedIds, deselectAll) => (
              <>
                <Button
                  variant="secondary"
                  size="small"
                  text="Restore selected"
                  onClick={() => void handleBatchRestore(selectedIds, deselectAll)}
                />
                <IconButton
                  variant="outline"
                  icon="delete-element"
                  label="Delete selected permanently"
                  class="enabled:hover:border-danger-line enabled:hover:bg-danger-soft enabled:hover:text-danger"
                  onClick={() => void handleBatchDelete(selectedIds, deselectAll)}
                />
              </>
            )}
            rowActions={(doc) => (
              <>
                <Button
                  variant="ghost"
                  size="small"
                  text="Restore"
                  onClick={() => void handleRestore(doc.id)}
                />
                <IconButton
                  icon="delete-element"
                  label="Delete permanently"
                  class="h-6 w-6 enabled:hover:text-danger [&_.svg-icon]:h-3.5 [&_.svg-icon]:w-3.5"
                  onClick={() => void handleDelete(doc.id)}
                />
              </>
            )}
          />
        </Show>
      </Show>
    </div>
  );
}
