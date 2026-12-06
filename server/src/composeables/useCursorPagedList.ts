import {
  type Accessor,
  createMemo,
  createRenderEffect,
  createSignal,
  on,
} from "solid-js";
import type { MaybeAccessor } from "./query.ts";
import { useQuery } from "./query.ts";
import { type QueryKey, queryHash } from "./queryCore.ts";

export interface CursorPagedListOptions<T> {
  queryKey: MaybeAccessor<QueryKey>;

  fetcher: (params: {
    limit: number;
    cursor?: string;
  }) => Promise<{ items: T[]; nextCursor: string | null }>;

  pageSize?: MaybeAccessor<number>;

  enabled?: MaybeAccessor<boolean>;
}

export interface CursorPagedListResult<T> {
  items: Accessor<T[]>;
  isLoading: Accessor<boolean>;
  isFetching: Accessor<boolean>;
  error: Accessor<Error | null>;
  hasPrevPage: Accessor<boolean>;
  hasNextPage: Accessor<boolean>;
  nextPage: () => void;
  prevPage: () => void;
  refresh: () => void;
}

export function useCursorPagedList<T>(
  options: CursorPagedListOptions<T>,
): CursorPagedListResult<T> {
  const { fetcher, enabled, queryKey } = options;
  const pageSize = () =>
    typeof options.pageSize === "function"
      ? options.pageSize()
      : (options.pageSize ?? 20);
  const baseKey = () =>
    typeof queryKey === "function" ? (queryKey as Accessor<QueryKey>)() : queryKey;

  const [cursors, setCursors] = createSignal<(string | undefined)[]>([undefined]);
  const [pageIndex, setPageIndex] = createSignal(0);
  const currentCursor = createMemo(() => cursors()[pageIndex()]);

  const fullQueryKey = () => [
    ...baseKey(),
    { limit: pageSize(), cursor: currentCursor() },
  ];

  const query = useQuery<{ items: T[]; nextCursor: string | null }>({
    queryKey: fullQueryKey,
    queryFn: () => fetcher({ limit: pageSize(), cursor: currentCursor() }),
    enabled: () =>
      enabled !== undefined
        ? typeof enabled === "function"
          ? enabled()
          : enabled
        : true,
    placeholderData: (previous) => previous,
  });

  const baseKeyHash = createMemo(() => queryHash(baseKey()));

  createRenderEffect(
    on(
      [baseKeyHash, pageSize],
      () => {
        setCursors([undefined]);
        setPageIndex(0);
      },
      { defer: true },
    ),
  );

  return {
    items: createMemo(() => query.data()?.items ?? []),
    isLoading: query.isPending,
    isFetching: query.isFetching,
    error: query.error,
    hasPrevPage: createMemo(() => pageIndex() > 0),
    hasNextPage: createMemo(() => Boolean(query.data()?.nextCursor)),
    nextPage: () => {
      const next = query.data()?.nextCursor;
      if (!next) return;
      const index = pageIndex();
      if (index + 1 >= cursors().length) setCursors((list) => [...list, next]);
      setPageIndex(index + 1);
    },
    prevPage: () => setPageIndex((index) => (index > 0 ? index - 1 : index)),
    refresh: () => {
      void query.refetch();
    },
  };
}
