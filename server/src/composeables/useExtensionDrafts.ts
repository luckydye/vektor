import { type Accessor, createMemo } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import { api, type ExtensionDraftBundle, type ExtensionInfo } from "#api/client.ts";
import { useMutation, useQuery, useQueryClient } from "./query.ts";
import { useSpace } from "./useSpace.ts";

function requireSpaceId(spaceId: string | null): string {
  if (!spaceId) throw new Error("No space selected");
  return spaceId;
}

/** The app drafts of the current space, for those who may edit it. */
export function useExtensionDrafts() {
  const { currentSpace, currentSpaceId } = useSpace();
  const { data } = useQuery({
    queryKey: createMemo(() => ["extension-drafts", currentSpaceId()]),
    queryFn: () => api.extensions.drafts(requireSpaceId(currentSpaceId())),
    enabled: createMemo(() => !!currentSpaceId() && canEdit(currentSpace()?.userRole)),
  });
  return createMemo(() => data() ?? []);
}

/** One draft's code, with what a reviewer can do about it. Loads once it is `shown`. */
export function useExtensionDraft(
  extensionId: Accessor<string>,
  shown: Accessor<boolean>,
) {
  const queryClient = useQueryClient();
  const { currentSpaceId } = useSpace();
  const {
    data,
    error,
    isPending,
  } = useQuery<ExtensionDraftBundle>({
    queryKey: createMemo(() => ["extension-drafts", currentSpaceId(), extensionId()]),
    queryFn: () =>
      api.extensions.draft(requireSpaceId(currentSpaceId()), extensionId()),
    enabled: createMemo(() => !!currentSpaceId() && shown()),
  });
  // Fetching the same package again must not restart its preview.
  const bundle = createMemo(data, undefined, {
    equals: (previous, next) => previous?.digest === next?.digest,
  });

  const applyMutation = useMutation<ExtensionInfo, ExtensionDraftBundle>({
    mutationFn: ({ id, digest }) =>
      api.extensions.applyDraft(requireSpaceId(currentSpaceId()), id, digest),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["extensions", currentSpaceId()] }),
  });
  const discardMutation = useMutation<void, string>({
    mutationFn: (id) =>
      api.extensions.discardDraft(requireSpaceId(currentSpaceId()), id),
  });

  return {
    bundle,
    error,
    isPending,
    isSaving: createMemo(() => applyMutation.isPending() || discardMutation.isPending()),
    apply: applyMutation.mutateAsync,
    discard: discardMutation.mutateAsync,
  };
}

/** The packages an extension's updates replaced, and restoring one of them. */
export function useExtensionVersions(extensionId: Accessor<string>) {
  const queryClient = useQueryClient();
  const { currentSpaceId } = useSpace();
  const { data, error, isPending } = useQuery({
    queryKey: createMemo(() => ["extension-versions", currentSpaceId(), extensionId()]),
    queryFn: () =>
      api.extensions.versions(requireSpaceId(currentSpaceId()), extensionId()),
    enabled: createMemo(() => !!currentSpaceId()),
  });
  const restoreMutation = useMutation<ExtensionInfo, number>({
    mutationFn: (versionId) =>
      api.extensions.restoreVersion(
        requireSpaceId(currentSpaceId()),
        extensionId(),
        versionId,
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["extensions", currentSpaceId()] });
      queryClient.invalidateQueries({
        queryKey: ["extension-versions", currentSpaceId()],
      });
    },
  });
  return {
    versions: createMemo(() => data() ?? []),
    error,
    isPending,
    isRestoring: restoreMutation.isPending,
    restore: restoreMutation.mutateAsync,
  };
}
