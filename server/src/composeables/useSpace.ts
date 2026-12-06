import { type Accessor, createContext, createMemo, useContext } from "solid-js";
import { api, type CurrentUser, type Space } from "#api/client.ts";

export type { Space };

import { type MaybeAccessor, useMutation, useQuery, useQueryClient } from "./query.ts";

export type { MaybeAccessor };

export const ActiveSpaceIdContext = createContext<Accessor<string | null>>(() => null);

export function useSpace(activeSpaceIdOverride?: Accessor<string | null>) {
  const queryClient = useQueryClient();
  const contextSpaceId = useContext(ActiveSpaceIdContext);
  const activeSpaceId = activeSpaceIdOverride ?? contextSpaceId;

  const { data: spaces, isPending } = useQuery<Space[]>({
    queryKey: ["wiki_spaces"],
    queryFn: () => api.spaces.get(),
    initialData: () => api.spaces.getCached(),
    subscribe: (callback) => api.spaces.subscribeCached(callback),
  });

  const currentSpace = createMemo<Space | null>(() => {
    const all = spaces();
    if (!all) return null;
    const active = activeSpaceId();
    if (active) return all.find((space) => space.id === active) ?? all[0] ?? null;
    return all[0] ?? null;
  });

  const spaceNotFound = createMemo(
    () => !isPending() && spaces() !== undefined && currentSpace() === null,
  );

  const { data: currentUser } = useQuery<CurrentUser>({
    queryKey: ["current_user"],
    queryFn: () => api.users.me(),
  });

  const createSpaceMutation = useMutation({
    mutationFn: async (params: {
      name: string;
      slug: string;
      preferences?: Record<string, string>;
    }) => await api.spaces.post(params),
  });

  const updateSpaceMutation = useMutation({
    mutationFn: async (params: {
      spaceId: string;
      name: string;
      slug: string;
      preferences?: Record<string, string>;
    }) => {
      const { spaceId, ...rest } = params;
      return await api.space.patch(spaceId, rest);
    },
  });

  const deleteSpaceMutation = useMutation({
    mutationFn: async (spaceId: string) => {
      await api.space.delete(spaceId);
      return spaceId;
    },
  });

  const leaveSpaceMutation = useMutation({
    mutationFn: async (spaceId: string) => {
      await api.space.leave(spaceId);
      return spaceId;
    },
  });

  const gainAccessMutation = useMutation({
    mutationFn: async (spaceId: string) => {
      const groups = currentUser()?.adminGroups ?? [];
      const userId = currentUser()?.id;
      const grantees: Array<{ groupId?: string; userId?: string }> =
        groups.length > 0
          ? groups.map((groupId) => ({ groupId }))
          : userId
            ? [{ userId }]
            : [];
      if (grantees.length === 0) throw new Error("No admin group to grant access to");

      for (const grantee of grantees) {
        await api.permissions.grant(spaceId, {
          ...grantee,
          type: "role",
          roleOrFeature: "owner",
          resourceType: "space",
          resourceId: spaceId,
        });
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["wiki_spaces"] }),
  });

  return {
    isLoading: isPending,
    currentSpace,
    currentSpaceId: createMemo(() => currentSpace()?.id ?? null),
    spaceNotFound,
    spaces,
    canCreateSpace: createMemo(() => currentUser()?.canCreateSpace),
    gainAccess: (spaceId: string) => gainAccessMutation.mutateAsync(spaceId),
    createSpace: (name: string, slug: string, preferences?: Record<string, string>) =>
      createSpaceMutation.mutateAsync({ name, slug, preferences }),
    updateSpace: (
      spaceId: string,
      name: string,
      slug: string,
      preferences?: Record<string, string>,
    ) => updateSpaceMutation.mutateAsync({ spaceId, name, slug, preferences }),
    deleteSpace: async (spaceId: string) => {
      await deleteSpaceMutation.mutateAsync(spaceId);
    },
    leaveSpace: async (spaceId: string) => {
      await leaveSpaceMutation.mutateAsync(spaceId);
    },
  };
}
