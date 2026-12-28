import { authenticateJobTokenOrSpaceRole, verifyAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import {
  errorResponse,
  jsonResponse,
  notFoundResponse,
  requireParam,
  requireUser,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";
import { blobs } from "#files/blobs.ts";
import { cancelRun, waitForRunSettled } from "#jobs/workflowRuns.ts";
import type { AccessServices } from "#services/services.ts";

/**
 * Read one workflow run
 *
 * GET /api/v1/spaces/:spaceId/workflows/runs/:runId
 * Returns the current state of a script workflow run. The result itself is a
 * JSON artifact; a hidden child document holds only its storage key and run
 * metadata in private properties. Log lines are the `workflow-run:{runId}`
 * series.
 *
 * @tag Workflows
 * @jobToken
 * @query wait Seconds (at most 50) to hold the response until the run has settled.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const runId = requireParam(context.var.params, "runId");

    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );

    const waitSeconds = Number(new URL(context.req.url).searchParams.get("wait") ?? 0);
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 50) {
      return errorResponse("wait must be between 0 and 50 seconds", 400);
    }

    await invoke(spaceId, "runs.ensureRecovered");
    const found = await invoke(spaceId, "runs.get", { runId });
    if (!found) return notFoundResponse("Run");
    const aclUserId = auth.type === "user" ? auth.user.id : auth.userId;
    if (aclUserId) {
      const readable = await filterReadableResources(
        context.var.services,
        spaceId,
        ResourceType.DOCUMENT,
        [found.documentId],
        {
          userId: aclUserId,
          userGroups: (await resolveIdentity(context.var.services.identity, aclUserId))
            .groups,
        },
      );
      if (!readable.has(found.documentId)) return notFoundResponse("Run");
    }
    await waitForRunSettled(runId, waitSeconds * 1000);
    const run = waitSeconds > 0 ? await invoke(spaceId, "runs.get", { runId }) : found;
    if (!run) return notFoundResponse("Run");
    return jsonResponse({
      runId,
      documentId: run.documentId,
      status: run.status,
      createdAt: run.createdAt.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      completedAt: run.completedAt?.toISOString() ?? null,
      sourceExtensionId: run.sourceExtensionId,
      runtimeInputs: run.runtimeInputs,
      error: run.error,
      resultArtifact: run.resultArtifactPath
        ? {
            key: run.resultArtifactPath,
            url: blobs.url(spaceId, run.resultArtifactPath),
          }
        : null,
    });
  }, "Failed to get run");

function cancelWorkflowRun(
  services: AccessServices,
  context: Parameters<ApiRouteHandler>[0],
) {
  return withApiErrorHandling(
    async () => {
      const user = requireUser(context);
      const spaceId = requireParam(context.var.params, "spaceId");
      const runId = requireParam(context.var.params, "runId");
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.SPACE, id: spaceId },
        user.id,
        Permission.EDITOR,
      );
      await invoke(spaceId, "runs.ensureRecovered");
      const run = await invoke(spaceId, "runs.get", { runId });
      if (!run) return notFoundResponse("Run");
      await verifyAccess(
        services,
        spaceId,
        { type: ResourceType.DOCUMENT, id: run.documentId },
        user.id,
        Permission.EDITOR,
      );
      await cancelRun(spaceId, runId);
      return jsonResponse({ ok: true });
    },
    {
      fallbackMessage: "Failed to cancel run",
      onError: () => errorResponse("Failed to cancel run", 500),
    },
  );
}

/**
 * Act on a running workflow, e.g. answer a pending step
 *
 * @tag Workflows
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  cancelWorkflowRun(context.var.services, context);

/**
 * Cancel or delete a workflow run
 *
 * @tag Workflows
 * @jobToken
 */
export const DELETE: ApiRouteHandler = (context) =>
  cancelWorkflowRun(context.var.services, context);
