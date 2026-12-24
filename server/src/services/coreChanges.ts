import { syncSpaceGuests } from "#acl/spaceRoles.ts";
import { type CoreChangeEvent, invoke } from "#core/client.ts";
import { deleteCachedTransforms } from "#files/imageTransform.ts";
import { appLogger } from "#observability/logger.ts";
import { changeToEvents, type SpaceChange } from "#realtime/changes.ts";
import { sendSyncEvent } from "#realtime/events.ts";
import { realtimeTopics } from "#realtime/protocol.ts";
import type { Services } from "#services/services.ts";

/** Passes what core changed on to everything in the server that follows a space. */
export function deliverChanges(
  services: Pick<Services, "authDb" | "spaceHost">,
  { spaceId, changes }: CoreChangeEvent,
): void {
  for (const raw of changes) {
    const change = raw as
      | SpaceChange
      | { kind: "wake" }
      | { kind: "searchRefresh"; documentId: string }
      | { kind: "fileDeleted"; path: string }
      | { kind: "reloaded" }
      | {
          kind: "document";
          documentId: string;
          action: "created" | "updated" | "deleted";
          content: boolean;
        }
      | {
          kind: "series";
          name: string;
          documentId: string | null;
          latestTs: number;
          count: number;
          points: unknown[];
        };
    switch (change.kind) {
      case "wake":
        services.spaceHost.at(spaceId, new Date());
        break;
      case "searchRefresh":
        void invoke(spaceId, "search.updateDocumentEmbedding", {
          id: change.documentId,
        }).catch((error: unknown) => {
          appLogger.error("Indexing a document for search failed", {
            spaceId,
            documentId: change.documentId,
            error,
          });
        });
        break;
      case "fileDeleted":
        void deleteCachedTransforms(spaceId, change.path).catch((error: unknown) => {
          appLogger.error("Failed to delete cached transforms", {
            spaceId,
            path: change.path,
            error,
          });
        });
        break;
      case "series": {
        const data = {
          kind: "series",
          name: change.name,
          documentId: change.documentId,
          latestTs: change.latestTs,
          count: change.count,
        };
        sendSyncEvent(
          spaceId,
          { topic: realtimeTopics.series(change.name), data },
          { topic: realtimeTopics.spaceEvents, data },
        );
        break;
      }
      case "document":
        if (change.action !== "deleted") break;
        void syncSpaceGuests(services.authDb, spaceId).catch((error: unknown) => {
          appLogger.error("Updating who may open a space failed", { spaceId, error });
        });
        break;
      case "reloaded":
        break;
      default:
        sendSyncEvent(spaceId, ...changeToEvents(change));
    }
  }
}
