import { createMemo, createSignal } from "solid-js";
import {
  api,
  type ExtensionInfo,
  type StoreCatalogue,
  type StoreExtension,
} from "#api/client.ts";
import { config } from "#config";
import { extensions as extensionRuntime } from "#extensions/manager.ts";
import { useMutation, useQuery, useQueryClient } from "./query.ts";
import { useSpace } from "./useSpace.ts";

export interface StoreListing {
  extension: StoreExtension;
  installed: ExtensionInfo | null;
  updateAvailable: boolean;
}

export function useExtensionStore(installed: () => ExtensionInfo[]) {
  const queryClient = useQueryClient();
  const { currentSpaceId } = useSpace();

  const [installError, setInstallError] = createSignal<string | null>(null);
  const [installingId, setInstallingId] = createSignal<string | null>(null);
  const [search, setSearch] = createSignal("");
  const [category, setCategory] = createSignal<string | null>(null);

  const storeEnabled = createMemo(() => config().MARKETPLACE_ENABLED === "1");

  const {
    data: catalogue,
    isPending: isLoading,
    error,
    refetch: refresh,
  } = useQuery({
    queryKey: createMemo(() => ["extension-store"]),
    queryFn: async (): Promise<StoreCatalogue> => await api.store.list(),
    enabled: storeEnabled,
  });

  const installedById = createMemo(() => {
    const map = new Map<string, ExtensionInfo>();
    for (const ext of installed()) map.set(ext.id, ext);
    return map;
  });

  const listings = createMemo<StoreListing[]>(() => {
    const query = search().trim().toLowerCase();
    const activeCategory = category();
    const byId = installedById();

    return (catalogue()?.extensions ?? [])
      .map((extension) => {
        const match = byId.get(extension.id) ?? null;
        return {
          extension,
          installed: match,
          updateAvailable: Boolean(match) && match?.version !== extension.version,
        };
      })
      .filter(({ extension }) => {
        if (activeCategory && !extension.categories.includes(activeCategory))
          return false;
        if (!query) return true;
        return [
          extension.name,
          extension.id,
          extension.description ?? "",
          extension.publisher,
          ...extension.keywords,
        ]
          .join(" ")
          .toLowerCase()
          .includes(query);
      });
  });

  const categories = createMemo(() => {
    const seen = new Set<string>();
    for (const extension of catalogue()?.extensions ?? []) {
      for (const item of extension.categories) seen.add(item);
    }
    return [...seen].sort();
  });

  const installMutation = useMutation({
    mutationFn: async ({
      extensionId,
      version,
    }: {
      extensionId: string;
      version?: string;
    }) => {
      const spaceId = currentSpaceId();
      if (!spaceId) throw new Error("No space selected");
      setInstallingId(extensionId);
      return await api.extensions.install(spaceId, extensionId, { version });
    },
    onSuccess: (extension) => {
      queryClient.invalidateQueries({ queryKey: ["extensions", currentSpaceId()] });
      setInstallError(null);
      setInstallingId(null);
      extensionRuntime.reloadExtension(extension.id);
    },
    onError: (err) => {
      setInstallError(err instanceof Error ? err.message : "Install failed");
      setInstallingId(null);
    },
  });

  const install = async (extensionId: string, version?: string) => {
    return await installMutation.mutateAsync({ extensionId, version });
  };

  return {
    storeEnabled,
    registry: createMemo(() => catalogue()?.registry ?? null),
    listings,
    categories,
    total: createMemo(() => catalogue()?.extensions.length ?? 0),
    isLoading,
    error,
    search,
    setSearch,
    category,
    setCategory,
    install,
    installError,
    installingId,
    isInstalling: installMutation.isPending,
    refresh,
  };
}
