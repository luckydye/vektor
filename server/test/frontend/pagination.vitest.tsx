import { createSignal, createRoot as solidCreateRoot } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClient, setFallbackQueryClient } from "#composeables/query.ts";
import { useCursorPagedList } from "#composeables/useCursorPagedList.ts";


const hosts: Array<() => void> = [];
afterEach(() => {
  for (const dispose of hosts.splice(0)) dispose();
});

async function settle(times = 8) {
  for (let i = 0; i < times; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function pagedFetcher() {
  const pages: Record<string, { items: string[]; nextCursor: string | null }> = {
    start: { items: ["a", "b"], nextCursor: "c2" },
    c2: { items: ["c", "d"], nextCursor: "c3" },
    c3: { items: ["e", "f"], nextCursor: null },
  };
  return vi.fn(
    async ({ cursor }: { limit: number; cursor?: string }) => pages[cursor ?? "start"]!,
  );
}

function runInRoot<T>(setup: () => T): T {
  let result!: T;
  const dispose = solidCreateRoot((disposeRoot) => {
    setFallbackQueryClient(new QueryClient());
    result = setup();
    return disposeRoot;
  });
  hosts.push(dispose);
  return result;
}

describe("useCursorPagedList (pager)", () => {
  it("shows one page at a time and can move both ways", async () => {
    const fetcher = pagedFetcher();
    const pager = runInRoot(() =>
      useCursorPagedList<string>({ queryKey: ["sp"], fetcher, pageSize: 2 }),
    );
    await settle();

    expect(pager.items()).toEqual(["a", "b"]);
    expect(pager.hasPrevPage()).toBe(false);
    expect(pager.hasNextPage()).toBe(true);

    pager.nextPage();
    await settle();
    expect(pager.items()).toEqual(["c", "d"]);
    expect(pager.hasPrevPage()).toBe(true);

    pager.prevPage();
    await settle();
    expect(pager.items()).toEqual(["a", "b"]);
    expect(pager.hasPrevPage()).toBe(false);
  });

  it("stops at the last page", async () => {
    const fetcher = pagedFetcher();
    const pager = runInRoot(() =>
      useCursorPagedList<string>({ queryKey: ["sq"], fetcher, pageSize: 2 }),
    );
    await settle();
    pager.nextPage();
    await settle();
    pager.nextPage();
    await settle();

    expect(pager.items()).toEqual(["e", "f"]);
    expect(pager.hasNextPage()).toBe(false);

    pager.nextPage();
    await settle();
    expect(pager.items()).toEqual(["e", "f"]);
  });

  it("serves a revisited page from cache with no loading flash", async () => {
    const fetcher = pagedFetcher();
    const pager = runInRoot(() =>
      useCursorPagedList<string>({ queryKey: ["sr"], fetcher, pageSize: 2 }),
    );
    await settle();
    pager.nextPage();
    await settle();
    const afterForward = fetcher.mock.calls.length;

    pager.prevPage();
    await settle();

    expect(pager.items()).toEqual(["a", "b"]);
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(afterForward + 1);
    expect(pager.isLoading()).toBe(false);
  });

  it("returns to the first page when the base key changes", async () => {
    const fetcher = pagedFetcher();
    const [listId, setListId] = createSignal("one");
    const pager = runInRoot(() =>
      useCursorPagedList<string>({
        queryKey: () => ["sk", listId()],
        fetcher,
        pageSize: 2,
      }),
    );
    await settle();
    pager.nextPage();
    await settle();
    expect(pager.hasPrevPage()).toBe(true);

    setListId("two");
    await settle();
    expect(pager.hasPrevPage()).toBe(false);
    expect(pager.items()).toEqual(["a", "b"]);
  });
});
