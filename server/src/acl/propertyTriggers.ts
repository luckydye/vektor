import { PermissionDeniedError } from "#acl/errors.ts";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { invoke } from "#core/client.ts";
import {
  canonicalPropertyKey,
  type DocumentPropertyPatch,
  InvalidDocumentPropertyPatchError,
  normalizeDocumentPropertyPatch,
  parseTriggerSpec,
  TRIGGER_PROPERTY_TYPE,
} from "#documents/properties.ts";
import type { AccessServices } from "#services/services.ts";
import { getSpace } from "#spaces/spaces.ts";
import {
  isWorkflowCreationEnabled,
  WORKFLOWS_DISABLED_MESSAGE,
} from "#utils/spacePreferences.ts";

function writerOf(key: string, userId: string | undefined): string {
  if (!userId) {
    throw new InvalidDocumentPropertyPatchError(
      `Trigger "${key}" needs a user to run its workflow as`,
    );
  }
  return userId;
}

export async function assertTriggersEnabled(
  services: AccessServices,
  spaceId: string,
): Promise<void> {
  if (!isWorkflowCreationEnabled((await getSpace(services, spaceId))?.preferences)) {
    throw new PermissionDeniedError(WORKFLOWS_DISABLED_MESSAGE);
  }
}

export async function authorizeTriggerWrites(
  services: AccessServices,
  spaceId: string,
  documentId: string | null,
  patch: DocumentPropertyPatch,
  userId: string | undefined,
): Promise<void> {
  const operations = normalizeDocumentPropertyPatch(patch);
  const existingTriggerKeys = new Set(
    documentId ? await invoke(spaceId, "properties.triggerKeys", { documentId }) : [],
  );

  for (const operation of operations) {
    if (operation.kind !== "update") continue;
    const writesTrigger =
      operation.type === TRIGGER_PROPERTY_TYPE ||
      (operation.type === undefined &&
        existingTriggerKeys.has(canonicalPropertyKey(operation.key)));
    if (!writesTrigger) continue;
    // Removing a trigger is always allowed: with workflows disabled it is the
    // only way to take an existing one out.
    if (operation.value === "") continue;
    await assertTriggersEnabled(services, spaceId);

    const writer = writerOf(operation.key, userId);
    const { workflow } = parseTriggerSpec(operation.key, operation.value);
    const target = await invoke(spaceId, "documents.get", {
      id: workflow,
    });
    if (target?.type !== "workflow") {
      throw new InvalidDocumentPropertyPatchError(
        `Trigger "${operation.key}" must name a workflow document`,
      );
    }
    await verifyAccess(
      services,
      spaceId,
      { type: ResourceType.DOCUMENT, id: workflow },
      writer,
      Permission.EDITOR,
    );
  }
}
