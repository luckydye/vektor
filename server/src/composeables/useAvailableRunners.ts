import { type Accessor, createMemo } from "solid-js";
import { api } from "#api/client.ts";
import { useQuery } from "./query.ts";
import { useSpace } from "./useSpace.ts";

export function useAvailableRunners(enabled: Accessor<boolean>) {
  const { currentSpaceId } = useSpace();
  const { data } = useQuery({
    queryKey: createMemo(() => ["available-runners", currentSpaceId()]),
    queryFn: async () => {
      const spaceId = currentSpaceId();
      if (!spaceId) throw new Error("No active space selected");
      return await api.runners.available(spaceId);
    },
    enabled: createMemo(() => !!currentSpaceId() && enabled()),
  });
  return data;
}
