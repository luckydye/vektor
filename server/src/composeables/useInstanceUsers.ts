import { type Accessor, createMemo, createSignal } from "solid-js";
import { api, type CurrentUser, type InstanceUser } from "#api/client.ts";
import { useQuery } from "./query.ts";
import { useCursorPagedList } from "./useCursorPagedList.ts";

const REGISTER_PAGE_SIZE = 50;

export function useInstanceUsers(active: Accessor<boolean>) {
  const { data: currentUser, error: currentUserError } = useQuery<CurrentUser>({
    queryKey: ["current_user"],
    queryFn: () => api.users.me(),
  });

  const isInstanceAdmin = createMemo(() => {
    const answered = currentUser()?.isAdmin;
    if (answered !== undefined) return answered;
    return currentUserError() ? false : undefined;
  });

  const [hasAnswered, setHasAnswered] = createSignal(false);

  const paged = useCursorPagedList<InstanceUser>({
    queryKey: ["instance_users"],
    fetcher: async ({ limit, cursor }) => {
      const page = await api.users.all({ limit, cursor });
      setHasAnswered(true);
      return { items: page.users, nextCursor: page.nextCursor };
    },
    enabled: createMemo(() => isInstanceAdmin() === true && active()),
    pageSize: REGISTER_PAGE_SIZE,
  });

  const error = createMemo(() => paged.error()?.message ?? null);

  return {
    isInstanceAdmin,
    users: paged.items,
    isLoading: createMemo(() => paged.isLoading() || (!hasAnswered() && !error())),
    isFetching: paged.isFetching,
    error,
    hasPrevPage: paged.hasPrevPage,
    hasNextPage: paged.hasNextPage,
    nextPage: paged.nextPage,
    prevPage: paged.prevPage,
  };
}
