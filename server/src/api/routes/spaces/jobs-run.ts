import { currentAttribution } from "#acl/attribution.ts";
import { authenticateJobTokenOrSpaceRole, canAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  jsonResponse,
  parseJsonBody,
  requireParam,
  withApiErrorHandling,
} from "#api/http.ts";
import type { ApiRouteHandler } from "#api/server/types.ts";

import { getExtensionPackage, listExtensions } from "#core/extensions.ts";
import { runJob } from "#jobs/scheduler.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * Run a job
 *
 * `node` runs it on that node (`vektor agent serve`).
 *
 * @tag Jobs
 * @jobToken
 * @body
 */
export const POST: ApiRouteHandler = (context) =>
  withApiErrorHandling(
    async () => {
      const spaceId = requireParam(context.var.params, "spaceId");

      const auth = await authenticateJobTokenOrSpaceRole(
        context.var.platform,
        context.var.credentials,
        spaceId,
        Permission.EDITOR,
      );
      const initiatedByUserId = auth.type === "user" ? auth.user.id : auth.userId;

      const body = await parseJsonBody<{
        extensionId?: string;
        jobId?: string;
        inputs?: Record<string, unknown>;
        stream?: boolean;
        node?: string;
      }>(context.req.raw);
      const { extensionId: requestedExtensionId, jobId, inputs = {}, node } = body;

      if (!jobId) return badRequestResponse("jobId is required");

      const store = { platform: context.var.platform, spaceId };
      const extensions = await listExtensions(store);
      let extensionId: string | undefined;
      let entry: string | undefined;
      if (requestedExtensionId !== undefined) {
        const ext = extensions.find((candidate) => candidate.id === requestedExtensionId);
        const jobDef = ext?.manifest.jobs?.find((j) => j.id === jobId);
        if (ext && jobDef) {
          extensionId = ext.id;
          entry = jobDef.entry;
        }
        if (!extensionId || !entry) {
          return badRequestResponse(
            `Job "${jobId}" not found in extension "${requestedExtensionId}"`,
          );
        }
      } else {
        for (const ext of extensions) {
          const jobDef = ext.manifest.jobs?.find((j) => j.id === jobId);
          if (jobDef) {
            extensionId = ext.id;
            entry = jobDef.entry;
            break;
          }
        }
        if (!extensionId || !entry) {
          return badRequestResponse(`Job "${jobId}" not found`);
        }
      }

      // Deliberate: the extension VIEWER check applies to user auth only; job tokens may run any enabled extension's job in their space, matching list_extensions.
      if (
        auth.type === "user" &&
        !(await canAccess(
          store.platform,
          spaceId,
          { type: ResourceType.EXTENSION, id: extensionId },
          auth.user.id,
          Permission.VIEWER,
        ))
      ) {
        return forbiddenResponse("You do not have access to this extension");
      }

      const attribution = currentAttribution() ?? { app: extensionId };
      const zipBuffer = await getExtensionPackage(store, extensionId);
      if (!zipBuffer)
        return badRequestResponse(`Extension package not found for job "${jobId}"`);

      if (body.stream) {
        const encoder = new TextEncoder();
        const abortController = new AbortController();
        const signal = AbortSignal.any([context.req.raw.signal, abortController.signal]);
        let closed = false;
        const stream = new ReadableStream({
          async start(controller) {
            const send = (data: unknown) => {
              if (closed) return;
              const payload = typeof data === "string" ? data : JSON.stringify(data);
              try {
                controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
              } catch (error) {
                closed = true;
                abortController.abort(error);
              }
            };

            try {
              const outputs = await runJob(
                context.var.platform,
                zipBuffer,
                entry,
                inputs,
                spaceId,
                (message) => send({ type: "log", message }),
                {
                  signal,
                  initiatedByUserId,
                  attribution,
                  jobId,
                  runner: node,
                },
              );
              send({ type: "output", outputs });
            } catch (err) {
              const error = err instanceof Error ? err.message : "Job run failed";
              send({ type: "error", error });
            }

            send("[DONE]");
            if (!closed) {
              closed = true;
              controller.close();
            }
          },
          cancel(reason) {
            closed = true;
            abortController.abort(reason);
          },
        });

        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
          },
        });
      }

      const logs: string[] = [];
      const outputs = await runJob(
        store.platform,
        zipBuffer,
        entry,
        inputs,
        spaceId,
        (msg) => logs.push(msg),
        {
          initiatedByUserId,
          attribution,
          jobId,
          runner: node,
        },
      );

      return jsonResponse({ outputs, logs });
    },
    {
      fallbackMessage: "Job run failed",
      onError: (error) => {
        const message = error instanceof Error ? error.message : String(error);
        appLogger.error("Job run error", { error: message });
        return errorResponse(message, 500);
      },
    },
  );
