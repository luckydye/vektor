export type BlockInstance = {
  update?: (props: unknown) => void;
  destroy?: () => void;
} | void;

export type BlockRenderContext = {
  props: unknown;
  update: (props: unknown) => void;
};

export type BlockType = {
  title: string;
  description?: string;
  icon?: string;
  defaults: unknown;
  render: (container: HTMLElement, context: BlockRenderContext) => BlockInstance;
  view?: (container: HTMLElement, props: unknown) => BlockInstance;
};

export type RegisteredBlockType = BlockType & { id: string };

export function createBlockTypes() {
  const types = new Map<string, RegisteredBlockType>();
  const listeners = new Set<() => void>();

  function changed() {
    for (const listener of [...listeners]) listener();
  }

  return {
    register(id: string, type: BlockType) {
      if (types.has(id)) throw new Error(`Block type is already registered: ${id}`);
      types.set(id, { ...type, id });
      changed();
    },
    unregister(id: string) {
      if (types.delete(id)) changed();
    },
    get: (id: string) => types.get(id),
    list: () => [...types.values()],
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type BlockTypes = ReturnType<typeof createBlockTypes>;
