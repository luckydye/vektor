import { PermissionDeniedError } from "#acl/errors.ts";
import { verifyAccess } from "#acl/guards.ts";
import { Permission, ResourceType } from "#acl/permissions.ts";
import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import {
  canonicalPropertyKey,
  type DocumentPropertyPatchOperation,
  InvalidDocumentPropertyPatchError,
  parseTriggerSpec,
  TRIGGER_PROPERTY_TYPE,
} from "#documents/properties.ts";
import type { Platform } from "#platform/platform.ts";
import { isWorkflowCreationEnabled } from "#utils/spacePreferences.ts";
import { getSpace } from "./spaces.ts";

function writerOf(key: string, userId: string | undefined): string {
  if (!userId) {
    throw new InvalidDocumentPropertyPatchError(
      `Trigger "${key}" needs a user to run its workflow as`,
    );
  }
  return userId;
}

/** Triggers start workflows, so they exist only where workflows are enabled. */
export async function assertTriggersEnabled(
  platform: Platform,
  spaceId: string,
): Promise<void> {
  if (!isWorkflowCreationEnabled((await getSpace(platform, spaceId))?.preferences)) {
    throw new PermissionDeniedError("Workflows are disabled for this space");
  }
}

/**
 * Refuse a patch that arms a trigger its writer could not run by hand: the
 * space must have workflows enabled, the workflow must exist and the writer
 * must hold EDITOR on it, the role a manual run requires. Runs before the write's transaction, since the ACL lookup reads
 * outside it.
 *
 * @param documentId The patched document, or null for one being created.
 */
export async function authorizeTriggerWrites(
  s: SpaceStore,
  documentId: string | null,
  operations: DocumentPropertyPatchOperation[],
  userId: string | undefined,
): Promise<void> {
  const existingTriggerKeys = new Set(
    documentId ? await invoke<string[]>(s, "properties.triggerKeys", { documentId }) : [],
  );

  for (const operation of operations) {
    if (operation.kind !== "update") continue;
    // An update naming no type keeps the stored one, so it rewrites a trigger too.
    const writesTrigger =
      operation.type === TRIGGER_PROPERTY_TYPE ||
      (operation.type === undefined &&
        existingTriggerKeys.has(canonicalPropertyKey(operation.key)));
    if (!writesTrigger) continue;
    await assertTriggersEnabled(s.platform, s.spaceId);
    if (operation.value === "") continue;

    const writer = writerOf(operation.key, userId);
    const { workflow } = parseTriggerSpec(operation.key, operation.value);
    const target = await invoke<{ type?: string | null } | null>(s, "documents.get", {
      id: workflow,
    });
    if (target?.type !== "workflow") {
      throw new InvalidDocumentPropertyPatchError(
        `Trigger "${operation.key}" must name a workflow document`,
      );
    }
    await verifyAccess(
      s.platform,
      s.spaceId,
      { type: ResourceType.DOCUMENT, id: workflow },
      writer,
      Permission.EDITOR,
    );
  }
}
