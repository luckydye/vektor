import { authenticateJobTokenOrSpaceRole, verifyAccess } from "#acl/guards.ts";
import { resolveIdentity } from "#acl/identity.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import {
  badRequestResponse,
  errorResponse,
  jsonResponse,
  notFoundResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";
import { invoke } from "#core/client.ts";

import { propertyValueToText } from "#documents/properties.ts";
import { startWorkflowRun } from "#jobs/workflowRuns.ts";
import type { WorkflowStepCache } from "#jobs/workflowStepCache.ts";
import { appLogger } from "#observability/logger.ts";

/**
 * List workflow runs
 *
 * With `documentId`: returns `{ runId, status }` for the latest run of that
 * document, or 404. Without it: returns `{ runs: [...], nextCursor }` for runs
 * in the space, cursor-paginated (pass the previous response's `nextCursor`
 * back as `?cursor=` for the next page).
 *
 * @tag Workflows
 * @jobToken
 * @paginated
 * @query documentId Return only the latest run of this document.
 * @query sourceExtensionId Filter to runs created directly by that extension.
 */
export const GET: ApiRouteHandler = (context) =>
  withApiErrorHandling(async () => {
    const spaceId = requireParam(context.var.params, "spaceId");
    const auth = await authenticateJobTokenOrSpaceRole(
      context.var.services,
      context.var.credentials,
      spaceId,
      Permission.VIEWER,
    );
    const aclUserId = auth.type === "user" ? auth.user.id : auth.userId;
    const viewerGroups = aclUserId
      ? (await resolveIdentity(context.var.services.identity, aclUserId)).groups
      : undefined;
    const readableDocuments = async (docIds: string[]): Promise<Set<string>> => {
      if (!aclUserId) return new Set(docIds);
      return await filterReadableResources(
        context.var.services,
        spaceId,
        ResourceType.DOCUMENT,
        [...new Set(docIds)],
        { userId: aclUserId, userGroups: viewerGroups },
      );
    };

    const documentId = new URL(context.req.url).searchParams.get("documentId");
    const sourceExtensionId = new URL(context.req.url).searchParams.get(
      "sourceExtensionId",
    );
    const filterDocumentId =
      new URL(context.req.url).searchParams.get("filterDocumentId") ?? undefined;

    await invoke(spaceId, "runs.ensureRecovered");

    if (documentId) {
      const runId = await invoke(spaceId, "runs.latestForDoc", { documentId });
      if (!runId) return notFoundResponse("Run");
      const run = await invoke(spaceId, "runs.get", { runId });
      if (!run) return notFoundResponse("Run");
      const readable = await readableDocuments([run.documentId]);
      if (!readable.has(run.documentId)) return notFoundResponse("Run");
      return jsonResponse({ runId, status: run.status });
    }

    const limitParam = new URL(context.req.url).searchParams.get("limit");
    const limitNum = limitParam ? parseInt(limitParam, 10) : NaN;
    const limit =
      Number.isFinite(limitNum) && limitNum > 0 ? Math.min(limitNum, 200) : 20;
    const cursor = new URL(context.req.url).searchParams.get("cursor") || undefined;

    const { runs: spaceRuns, nextCursor } = await invoke(spaceId, "runs.list", {
      sourceExtensionId,
      documentId: filterDocumentId,
      cursor,
      limit,
    });
    const readable = await readableDocuments(
      spaceRuns.map((entry) => entry.run.documentId),
    );
    const readableRuns = spaceRuns.filter((entry) => readable.has(entry.run.documentId));
    const documentsById = await invoke(spaceId, "documents.getByIds", {
      ids: readableRuns.map((entry) => entry.run.documentId),
    });

    const allRuns = readableRuns.map(({ id: runId, run }) => {
      const doc = documentsById[run.documentId];
      return {
        runId,
        documentId: run.documentId,
        documentSlug: doc?.slug ?? null,
        documentTitle: doc?.properties.title
          ? propertyValueToText(doc.properties.title)
          : run.documentId,
        status: run.status,
        createdAt: run.createdAt.toISOString(),
        startedAt: run.startedAt?.toISOString() ?? null,
        finishedAt: run.completedAt?.toISOString() ?? null,
        sourceExtensionId: run.sourceExtensionId,
        runtimeInputs: run.runtimeInputs,
      };
    });

    return jsonResponse({ runs: allRuns, limit, nextCursor });
  }, "Failed to get runs");

/**
 * Start a workflow run
 *
 * Returns `202 { runId }` immediately; execution proceeds in the background.
 * `node` runs the script and its jobs on that node (`vektor agent serve`).
 *
 * @tag Workflows
 * @jobToken
 * @status 202
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");
      const auth = await authenticateJobTokenOrSpaceRole(
        context.var.services,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
      );
      const initiatedByUserId = auth.type === "user" ? auth.user.id : auth.userId;

      const body = await parseJsonBody<{
        documentId?: string;
        inputs?: Record<string, unknown>;
        sourceExtensionId?: string;
        resumeFromRunId?: string;
        node?: string;
      }>(context.req.raw);
      const { sourceExtensionId, resumeFromRunId, node } = body;

      let documentId = body.documentId;
      let inputs = body.inputs;
      let seedCache: WorkflowStepCache | undefined;
      if (resumeFromRunId) {
        await invoke(spaceId, "runs.ensureRecovered");
        const priorRun = await invoke(spaceId, "runs.get", { runId: resumeFromRunId });
        if (!priorRun) return notFoundResponse("Run");
        if (documentId && documentId !== priorRun.documentId) {
          return badRequestResponse("documentId does not match the resumed run");
        }
        if (initiatedByUserId) {
          await verifyAccess(
            context.var.services,
            spaceId,
            { type: ResourceType.DOCUMENT, id: priorRun.documentId },
            initiatedByUserId,
            Permission.EDITOR,
          );
        }
        if (priorRun.status === "pending" || priorRun.status === "running") {
          return badRequestResponse("Cannot resume a run that is still in progress");
        }
        const resumeState = await invoke(spaceId, "runs.readResumeState", {
          runId: resumeFromRunId,
        });
        if (!resumeState) {
          return badRequestResponse(
            "This run has no resume state; start a new run instead",
          );
        }
        documentId ??= priorRun.documentId;
        inputs ??= resumeState.inputs;
        seedCache = resumeState.steps;
      }

      if (!documentId) return badRequestResponse("documentId is required");

      if (initiatedByUserId) {
        await verifyAccess(
          context.var.services,
          spaceId,
          { type: ResourceType.DOCUMENT, id: documentId },
          initiatedByUserId,
          Permission.EDITOR,
        );
      }

      const doc = await invoke(spaceId, "documents.get", { id: documentId });
      if (!doc) return notFoundResponse("Document");
      if (doc.type !== "workflow") {
        return badRequestResponse("Document type must be 'workflow'");
      }

      const runId = await startWorkflowRun(context.var.services, spaceId, documentId, {
        initiatedByUserId,
        sourceExtensionId,
        runtimeInputs: inputs,
        seedCache,
        runner: node,
      });

      return jsonResponse({ runId }, 202);
    },
    {
      fallbackMessage: "Failed to start workflow run",
      onError: (error) => {
        appLogger.error("Start workflow run error", {
          error: error instanceof Error ? error.message : String(error),
        });
        return errorResponse("Failed to start workflow run", 500);
      },
    },
  );
