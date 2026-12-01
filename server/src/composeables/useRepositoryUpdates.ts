import type { Accessor } from "solid-js";
import { useQueryClient } from "#composeables/query.ts";
import { useSync } from "#composeables/useSync.ts";
import { gitRefsUpdatedKind } from "#realtime/changes.ts";
import { realtimeTopics } from "#realtime/protocol.ts";

/**
 * Refetch everything read from a repository once its branches move — a push or
 * a bot's commit — so a browse or a preview follows the history as it lands.
 */
export function useRepositoryUpdates(
  spaceId: Accessor<string>,
  documentId: Accessor<string>,
): void {
  const queryClient = useQueryClient();
  useSync(
    spaceId,
    () => [realtimeTopics.document(documentId())],
    (_topics, event) => {
      const topic = realtimeTopics.document(documentId());
      const moved = event.events.some(
        (entry) => entry.topic === topic && entry.data?.kind === gitRefsUpdatedKind,
      );
      // A resync carries no data: whatever was missed may have been a commit.
      if (!moved && !event.resync) return;
      queryClient.invalidateQueries({ queryKey: ["git", spaceId(), documentId()] });
    },
  );
}
