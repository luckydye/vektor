export const PINNED_SPACES_KEY = "pinned-spaces";

export const PINNED_SPACES_CODEC = {
  parse: (raw: string) => new Set<string>(JSON.parse(raw)),
  serialize: (ids: Set<string>) => JSON.stringify([...ids]),
};

export const SPACE_SELECTOR_MINIMUM = 6;

export function spaceSelectorSlots<T extends { id: string }>(
  spaces: readonly T[],
  pinnedIds: ReadonlySet<string>,
  minimum: number = SPACE_SELECTOR_MINIMUM,
): T[] {
  const pinned = spaces.filter((space) => pinnedIds.has(space.id));
  const rest = spaces.filter((space) => !pinnedIds.has(space.id));
  return [...pinned, ...rest.slice(0, Math.max(0, minimum - pinned.length))];
}
