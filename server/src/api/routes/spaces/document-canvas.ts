import { type BBox, describeCanvas } from "@vektorapp/canvas/server";
import { authenticateJobTokenOrSpaceRole } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiContext, ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import {
  CanvasCatchUpError,
  type CanvasLoadQuery,
  canvasWorkingSet,
  readLiveCanvasSnapshot,
} from "#realtime/canvasStore.ts";

export async function canvasRequest(context: ApiContext, permission: Permission) {
  const spaceId = requireParam(context.var.params, "spaceId");
  const id = requireParam(context.var.params, "documentId");
  const store = { platform: context.var.platform, spaceId };
  const auth = await authenticateJobTokenOrSpaceRole(
    store.platform,
    context.var.credentials,
    spaceId,
    permission,
    { type: ResourceType.DOCUMENT, id },
  );
  const document = await invoke(store, "documents.get", { id });
  if (!document) throw notFoundResponse("Document");
  if (document.type !== "canvas") throw badRequestResponse("Not a canvas document");
  return {
    spaceId,
    id,
    store,
    document,
    auth,
    snapshot: () => readLiveCanvasSnapshot(store, id),
  };
}

/**
 * Read a canvas as elements
 *
 * The live canvas as flat elements addressed by id, positioned relative to the
 * frame each sits in: the representation the agent tools edit.
 *
 * @tag Documents
 * @jobToken
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { snapshot } = await canvasRequest(context, Permission.VIEWER);
    return jsonResponse(await describeCanvas(await snapshot()));
  }, "Failed to read canvas");

function parseLoadQuery(body: Record<string, unknown>): CanvasLoadQuery {
  const query: CanvasLoadQuery = {};
  if (body.view !== undefined) {
    const view = body.view;
    if (
      !Array.isArray(view) ||
      view.length !== 4 ||
      !view.every((value) => typeof value === "number" && Number.isFinite(value))
    ) {
      throw badRequestResponse("view must be [x0, y0, x1, y1]");
    }
    query.view = view as BBox;
  }
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || !body.ids.every((id) => typeof id === "string")) {
      throw badRequestResponse("ids must be a list of strings");
    }
    query.ids = body.ids as string[];
  }
  if (body.since !== undefined) {
    if (typeof body.since !== "number" || typeof body.epoch !== "string") {
      throw badRequestResponse("since needs a number and an epoch");
    }
    query.since = body.since;
    query.epoch = body.epoch;
  }
  return query;
}

/**
 * Load canvas objects
 *
 * Streams `application/vnd.vektor.canvas` records: the objects in `view`, the
 * named `ids`, every record after `since` in `epoch` (409 when that cannot be
 * answered), or everything for an empty query.
 *
 * @tag Documents
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const { store, id } = await canvasRequest(context, Permission.VIEWER);
    const query = parseLoadQuery(await parseJsonBody(context.req.raw));
    const canvas = await canvasWorkingSet(store, id);
    let records: AsyncGenerator<Uint8Array>;
    try {
      records = canvas.load(query);
    } catch (error) {
      if (error instanceof CanvasCatchUpError) return errorResponse(error.message, 409);
      throw error;
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await records.next();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      async cancel() {
        await records.return(undefined);
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "application/vnd.vektor.canvas",
        "Cache-Control": "no-store",
      },
    });
  }, "Failed to load canvas");
