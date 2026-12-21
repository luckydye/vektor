import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { getLiveDocumentContent } from "#realtime/yjsRooms.ts";
import { createRun } from "./runStore.ts";
import { executeWorkflowScript } from "./workflowScript.ts";
import type { WorkflowStepCache } from "./workflowStepCache.ts";

export async function startWorkflowRun(
  store: SpaceStore,
  documentId: string,
  options: {
    initiatedByUserId: string | null;
    sourceExtensionId?: string | null;
    runtimeInputs?: Record<string, unknown>;
    seedCache?: WorkflowStepCache;
    runner?: string;
  },
): Promise<string> {
  const { spaceId } = store;
  const doc = await invoke(store, "documents.get", { id: documentId });
  if (!doc) {
    throw new Error("Workflow document not found");
  }
  if (doc.type !== "workflow") {
    throw new Error("Document type must be 'workflow'");
  }

  const code = getLiveDocumentContent(
    spaceId,
    documentId,
    doc.type,
    (await invoke(store, "documents.content", { id: documentId })) ?? "",
  );
  if (!code?.trim()) {
    throw new Error("Workflow script is empty");
  }

  const runId = await createRun(
    store,
    documentId,
    doc.createdBy,
    options.initiatedByUserId,
    options.sourceExtensionId ?? null,
    options.runtimeInputs ?? {},
  );
  executeWorkflowScript(store.platform, spaceId, runId, code, {
    runtimeInputs: options.runtimeInputs,
    seedCache: options.seedCache,
    runner: options.runner,
  }).catch(() => {});

  return runId;
}
