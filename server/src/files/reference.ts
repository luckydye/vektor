import type { Identity } from "@vektorapp/identity";
import {
  authenticateDocumentAccess,
  authenticateJobTokenOrSpaceRole,
  authenticateSpaceAccess,
  type CallerCredentials,
} from "#acl/guards.ts";
import { type AclViewer, Permission, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import { requireChatSession } from "#chat/access.ts";
import { invoke } from "#core/client.ts";
import type { AccessServices } from "#services/services.ts";

export function isChatReference(referenceId: string): boolean {
  return referenceId.startsWith("chat_");
}

export async function authorizeReferenceUpload(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
  referenceId: string | null,
): Promise<void> {
  if (referenceId && isChatReference(referenceId)) {
    await requireChatSession(services, credentials, spaceId, referenceId, "post");
    return;
  }

  await authenticateSpaceAccess(services, credentials, spaceId, Permission.EDITOR, {
    allowResourceGrants: true,
  });
  await authenticateJobTokenOrSpaceRole(
    services,
    credentials,
    spaceId,
    Permission.EDITOR,
    referenceId ? { type: ResourceType.DOCUMENT, id: referenceId } : undefined,
  );
}

export async function authorizeReferenceRead(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
  referenceId: string | null,
  options?: { shareLinks?: boolean },
): Promise<void> {
  if (referenceId && isChatReference(referenceId)) {
    await requireChatSession(services, credentials, spaceId, referenceId, "read");
    return;
  }

  if (referenceId) {
    await authenticateDocumentAccess(
      services,
      credentials,
      spaceId,
      referenceId,
      Permission.VIEWER,
      options,
    );
    return;
  }

  await authenticateSpaceAccess(services, credentials, spaceId, Permission.VIEWER);
}

export async function authorizeReferenceDelete(
  services: AccessServices,
  credentials: CallerCredentials,
  spaceId: string,
  referenceId: string | null,
): Promise<void> {
  if (referenceId && isChatReference(referenceId)) {
    await requireChatSession(services, credentials, spaceId, referenceId, "edit");
    return;
  }

  await authenticateJobTokenOrSpaceRole(
    services,
    credentials,
    spaceId,
    Permission.EDITOR,
    referenceId ? { type: ResourceType.DOCUMENT, id: referenceId } : undefined,
  );
}

async function filterReadableChatReferences(
  spaceId: string,
  chatIds: string[],
  viewer: AclViewer | null,
): Promise<Set<string>> {
  if (chatIds.length === 0 || !viewer || viewer.documentScope) {
    return new Set();
  }
  const readable = new Set<string>();
  const sessions = await Promise.all(
    chatIds.map((sessionId) => invoke(spaceId, "chat.get", { sessionId })),
  );
  for (const session of sessions) {
    if (!session) continue;
    if (
      session.visibility === "space" ||
      (session.visibility === "private" && session.createdBy === viewer.userId)
    ) {
      readable.add(session.id);
    }
  }
  return readable;
}

export async function filterAccessibleFiles<T extends { referenceId: string | null }>(
  identity: Identity,
  spaceId: string,
  files: T[],
  viewer: AclViewer | null,
): Promise<T[]> {
  const uniqueRefs = [
    ...new Set(
      files
        .map((file) => file.referenceId)
        .filter((referenceId): referenceId is string => referenceId !== null),
    ),
  ];
  const chatIds = uniqueRefs.filter(isChatReference);
  const docIds = uniqueRefs.filter((id) => !isChatReference(id));

  const [readableChatIds, readableDocIds] = await Promise.all([
    filterReadableChatReferences(spaceId, chatIds, viewer),
    viewer
      ? filterReadableResources(
          identity,
          spaceId,
          ResourceType.DOCUMENT,
          docIds,
          viewer,
        )
      : Promise.resolve(new Set(docIds)),
  ]);

  return files.filter((file) => {
    if (file.referenceId === null) {
      return !viewer?.documentScope;
    }
    if (isChatReference(file.referenceId)) {
      return readableChatIds.has(file.referenceId);
    }
    return readableDocIds.has(file.referenceId);
  });
}
