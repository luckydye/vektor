import {
  type Accessor,
  createContext,
  createMemo,
  createRenderEffect,
  createSignal,
  onCleanup,
  onMount,
  untrack,
  useContext,
} from "solid-js";
import { isServer } from "solid-js/web";
import {
  fetchEntry,
  QueryCache,
  type QueryCacheOptions,
  type QueryDataUpdater,
  type QueryDefaults,
  type QueryEntry,
  type QueryKey,
  queryHash,
  toError,
} from "./queryCore.ts";

export type MaybeAccessor<T> = T | Accessor<T>;

export function access<T>(value: MaybeAccessor<T>): T {
  return typeof value === "function" ? (value as Accessor<T>)() : value;
}

interface UseQueryOptions<TData> {
  enabled?: MaybeAccessor<boolean>;
  initialData?: () => TData | Promise<TData | undefined> | undefined;
  placeholderData?: (previousData: TData | undefined) => TData | undefined;
  queryFn: () => Promise<TData>;
  queryKey: MaybeAccessor<QueryKey>;
  subscribe?: (callback: (data: TData | undefined) => void) => () => void;
  staleTime?: number;
}

interface UseMutationOptions<TData, TVariables, TContext> {
  mutationFn: (variables: TVariables) => Promise<TData>;
  onError?: (
    error: Error,
    variables: TVariables,
    context: TContext | undefined,
  ) => void | Promise<void>;
  onMutate?: (variables: TVariables) => TContext | Promise<TContext>;
  onSettled?: (
    data: TData | undefined,
    error: Error | null,
    variables: TVariables,
    context: TContext | undefined,
  ) => void | Promise<void>;
  onSuccess?: (
    data: TData,
    variables: TVariables,
    context: TContext | undefined,
  ) => void | Promise<void>;
}

interface UseInfiniteQueryOptions<TPage, TPageParam> {
  enabled?: MaybeAccessor<boolean>;
  getNextPageParam: (lastPage: TPage, allPages: TPage[]) => TPageParam | undefined;
  initialPageParam: TPageParam;
  queryFn: (context: { pageParam: TPageParam }) => Promise<TPage>;
  queryKey: MaybeAccessor<QueryKey>;
  placeholderData?: UseQueryOptions<InfiniteData<TPage, TPageParam>>["placeholderData"];
  staleTime?: number;
}

interface InfiniteData<TPage, TPageParam = unknown> {
  pages: TPage[];
  pageParams: TPageParam[];
}

export class QueryClient {
  private readonly cache: QueryCache;

  constructor(options: QueryCacheOptions = {}) {
    this.cache = new QueryCache(options);
  }

  getDefaultOptions(): QueryDefaults {
    return this.cache.getDefaultOptions();
  }

  getEntry<T>(queryKey: QueryKey): QueryEntry<T> {
    return this.cache.getEntry<T>(queryKey);
  }

  setQueryData<T>(
    queryKey: QueryKey,
    updater: QueryDataUpdater<T>,
    options?: { stale?: boolean },
  ): void {
    this.cache.setQueryData(queryKey, updater, options);
  }

  getQueryData<T>(queryKey: QueryKey): T | undefined {
    return this.cache.getQueryData<T>(queryKey);
  }

  invalidateQueries(options: { queryKey: QueryKey }): void {
    this.cache.invalidateQueries(options);
  }

  removeEntry(hash: string): void {
    this.cache.removeEntry(hash);
  }
}

export const QueryClientContext = createContext<QueryClient>();

let fallbackQueryClient = new QueryClient();

export function setFallbackQueryClient(client: QueryClient): void {
  fallbackQueryClient = client;
}

export function useQueryClient(): QueryClient {
  return useContext(QueryClientContext) ?? fallbackQueryClient;
}

function resolveEnabled(enabled: MaybeAccessor<boolean> | undefined): boolean {
  return enabled === undefined ? true : access(enabled);
}

function isThenable<T>(value: T | Promise<T> | undefined): value is Promise<T> {
  return typeof (value as { then?: unknown } | undefined)?.then === "function";
}

export interface QueryResult<TData> {
  data: Accessor<TData | undefined>;
  error: Accessor<Error | null>;
  isError: Accessor<boolean>;
  isFetching: Accessor<boolean>;
  isLoading: Accessor<boolean>;
  isPending: Accessor<boolean>;
  refetch: () => Promise<TData | undefined>;
}

export function useQuery<TData = unknown>(
  options: UseQueryOptions<TData>,
): QueryResult<TData> {
  const queryClient = useQueryClient();
  const [data, setData] = createSignal<TData | undefined>(undefined);
  const [error, setError] = createSignal<Error | null>(null);
  const [hasData, setHasData] = createSignal(false);
  const [isFetching, setIsFetching] = createSignal(false);
  const [isEnabled, setIsEnabled] = createSignal(false);

  let currentEntry: QueryEntry<TData> | null = null;
  let currentObserver: (() => void) | null = null;
  let currentFetcher: (() => Promise<unknown>) | null = null;
  let currentDataSubscription: (() => void) | null = null;
  let hasPlaceholder = false;
  let placeholderData: TData | undefined;
  let previousData: TData | undefined;
  let hydrated = false;
  let pendingSeed: (() => void) | null = null;

  // Cached data must not be painted before hydration finishes, or the client
  // DOM no longer matches what the server rendered.
  onMount(() => {
    hydrated = true;
    const seed = pendingSeed;
    pendingSeed = null;
    seed?.();
  });

  const cleanup = () => {
    if (!currentEntry) return;

    if (currentObserver) currentEntry.observers.delete(currentObserver);
    if (currentFetcher) currentEntry.fetchers.delete(currentFetcher);
    currentDataSubscription?.();

    const entry = currentEntry;
    currentEntry = null;
    currentObserver = null;
    currentFetcher = null;
    currentDataSubscription = null;

    if (entry.observers.size === 0) {
      if (entry.gcTimer) clearTimeout(entry.gcTimer);
      const gcTime = queryClient.getDefaultOptions().gcTime;
      if (gcTime !== undefined) {
        entry.gcTimer = setTimeout(() => {
          if (entry.observers.size === 0) queryClient.removeEntry(entry.hash);
        }, gcTime);
      }
    }
  };

  const attach = (queryKey: QueryKey, enabled: boolean) => {
    const entry = queryClient.getEntry<TData>(queryKey);
    const hadCachedData = entry.hasData;

    if (entry.gcTimer) {
      clearTimeout(entry.gcTimer);
      entry.gcTimer = null;
    }

    entry.queryFn = options.queryFn;
    entry.staleTime = options.staleTime ?? queryClient.getDefaultOptions().staleTime ?? 0;
    currentEntry = entry;
    setIsEnabled(enabled);
    hasPlaceholder = false;
    placeholderData = undefined;

    if (!hadCachedData && options.placeholderData) {
      const placeholder = options.placeholderData(previousData);
      if (placeholder !== undefined) {
        placeholderData = placeholder;
        hasPlaceholder = true;
      }
    }

    currentObserver = () => {
      if (entry.hasData) {
        hasPlaceholder = false;
        placeholderData = undefined;
        setData(() => entry.data);
        setHasData(true);
      } else if (hasPlaceholder) {
        setData(() => placeholderData);
        setHasData(true);
      } else {
        setData(undefined);
        setHasData(false);
      }
      setError(entry.error);
      setIsFetching(entry.isFetching);
    };

    currentFetcher = async () => {
      if (isServer) return undefined;
      if (!untrack(() => resolveEnabled(options.enabled))) return undefined;
      return await fetchEntry(entry, true).catch(() => undefined);
    };

    if (!hadCachedData && options.initialData) {
      const initialData = options.initialData();
      if (isThenable(initialData)) {
        void initialData
          .then((value) => {
            if (entry !== currentEntry || entry.hasData || value === undefined) return;
            queryClient.setQueryData(queryKey, value);
          })
          .catch(() => undefined);
      } else if (initialData !== undefined) {
        const seed = () => {
          if (entry !== currentEntry || entry.hasData) return;
          // A synchronous cache hit paints immediately and still refreshes.
          entry.data = initialData;
          entry.hasData = true;
          entry.error = null;
          entry.updatedAt = 0;
          currentObserver?.();
        };
        if (hydrated) seed();
        else pendingSeed = seed;
      }
    }

    entry.observers.add(currentObserver);
    entry.fetchers.add(currentFetcher);
    currentObserver();

    if (options.subscribe) {
      let shared = entry.subscription;
      if (!shared) {
        shared = { dispose: () => {}, observers: 0 };
        entry.subscription = shared;
        shared.dispose = options.subscribe((nextData) => {
          if (nextData === undefined) return;
          queryClient.setQueryData(queryKey, nextData);
        });
      }
      shared.observers += 1;
      currentDataSubscription = () => {
        shared.observers -= 1;
        if (shared.observers > 0) return;
        entry.subscription = null;
        shared.dispose();
      };
    }

    if (enabled && !isServer) {
      void fetchEntry(entry).catch(() => undefined);
      return;
    }

    if (enabled && !entry.hasData) {
      setIsFetching(true);
    }
  };

  const keyHash = createMemo(() => queryHash(access(options.queryKey)));

  createRenderEffect(() => {
    void keyHash();
    const enabled = resolveEnabled(options.enabled);

    untrack(() => {
      const queryKey = access(options.queryKey);
      previousData = data();
      cleanup();
      attach(queryKey, enabled);
    });
  });

  onCleanup(cleanup);

  const isPending = createMemo(() => isEnabled() && !hasData() && isFetching());

  return {
    data,
    error,
    isError: createMemo(() => error() !== null),
    isFetching,
    isLoading: isPending,
    isPending,
    refetch: async () => {
      if (!currentEntry) return undefined;
      return await fetchEntry(currentEntry, true).catch(() => undefined);
    },
  };
}

export function useMutation<TData = unknown, TVariables = void, TContext = unknown>(
  options: UseMutationOptions<TData, TVariables, TContext>,
) {
  const [data, setData] = createSignal<TData | undefined>(undefined);
  const [error, setError] = createSignal<Error | null>(null);
  const [isPending, setIsPending] = createSignal(false);

  const mutateAsync = async (variables: TVariables): Promise<TData> => {
    let context: TContext | undefined;
    setIsPending(true);
    setError(null);

    try {
      context = await options.onMutate?.(variables);
      const result = await options.mutationFn(variables);
      setData(() => result);
      await options.onSuccess?.(result, variables, context);
      await options.onSettled?.(result, null, variables, context);
      return result;
    } catch (rawError) {
      const mutationError = toError(rawError);
      setError(mutationError);
      await options.onError?.(mutationError, variables, context);
      await options.onSettled?.(undefined, mutationError, variables, context);
      throw mutationError;
    } finally {
      setIsPending(false);
    }
  };

  return {
    data,
    error,
    isError: createMemo(() => error() !== null),
    isPending,
    mutate: (variables: TVariables): void => {
      void mutateAsync(variables).catch(() => undefined);
    },
    mutateAsync,
  };
}

export function useInfiniteQuery<TPage, TPageParam = unknown>(
  options: UseInfiniteQueryOptions<TPage, TPageParam>,
) {
  const [isFetchingNextPage, setIsFetchingNextPage] = createSignal(false);
  const [pageError, setPageError] = createSignal<Error | null>(null);
  const queryClient = useQueryClient();

  const query = useQuery<InfiniteData<TPage, TPageParam>>({
    enabled: options.enabled,
    queryKey: options.queryKey,
    queryFn: async () => {
      const firstPage = await options.queryFn({ pageParam: options.initialPageParam });
      return { pageParams: [options.initialPageParam], pages: [firstPage] };
    },
    placeholderData: options.placeholderData,
    staleTime: options.staleTime,
  });

  const hasNextPage = createMemo(() => {
    const current = query.data();
    if (!current || current.pages.length === 0) return false;

    return (
      options.getNextPageParam(current.pages[current.pages.length - 1], current.pages) !==
      undefined
    );
  });

  const fetchNextPage = async () => {
    const current = untrack(query.data);
    if (!current || current.pages.length === 0 || untrack(isFetchingNextPage)) return;

    const nextPageParam = options.getNextPageParam(
      current.pages[current.pages.length - 1],
      current.pages,
    );
    if (nextPageParam === undefined) return;

    setIsFetchingNextPage(true);
    try {
      const nextPage = await options.queryFn({ pageParam: nextPageParam });
      queryClient.setQueryData<InfiniteData<TPage, TPageParam>>(
        access(options.queryKey),
        (old) => ({
          pageParams: [...(old?.pageParams ?? []), nextPageParam],
          pages: [...(old?.pages ?? []), nextPage],
        }),
      );
    } catch (rawError) {
      setPageError(toError(rawError));
    } finally {
      setIsFetchingNextPage(false);
    }
  };

  return {
    ...query,
    error: createMemo(() => pageError() ?? query.error()),
    isError: createMemo(() => (pageError() ?? query.error()) !== null),
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  };
}
