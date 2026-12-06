import type { Accessor } from "solid-js";
import { PINNED_SPACES_CODEC, PINNED_SPACES_KEY } from "#utils/pinnedSpaces.ts";
import { usePersistedState } from "./usePersistedState.ts";

export interface PinnedSpaces {
  pinnedSpaceIds: Accessor<ReadonlySet<string>>;
  isPinned: (spaceId: string) => boolean;
  togglePin: (spaceId: string) => void;
}

export function usePinnedSpaces(): PinnedSpaces {
  const { value, commit } = usePersistedState<Set<string>>({
    key: PINNED_SPACES_KEY,
    fallback: new Set(),
    ...PINNED_SPACES_CODEC,
  });

  return {
    pinnedSpaceIds: value,
    isPinned: (spaceId) => value().has(spaceId),
    togglePin(spaceId) {
      const next = new Set(value());
      if (!next.delete(spaceId)) next.add(spaceId);
      commit(next);
    },
  };
}
