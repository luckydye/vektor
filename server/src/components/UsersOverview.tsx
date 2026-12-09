import { For, Show } from "solid-js";
import "./AvatarElement.ts";
import { PagerCursor } from "./PagerCursor.tsx";
import { useTranslation } from "#composeables/useTranslation.ts";

export interface OverviewUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  groups: string[];
  joined: string;
}

interface Props {
  users: OverviewUser[];
  loading?: boolean;
  error?: string | null;
  paging?: boolean;
  hasPrevPage?: boolean;
  hasNextPage?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
}

export function UsersOverview(props: Props) {
  const t = useTranslation();

  return (
    <div class="space-y-8 px-xs pt-m pb-20 lg:px-xl">
      <div class="flex items-center justify-between gap-3xs">
        <h1 class="font-semibold text-foreground text-size-title">{t("Users")}</h1>
        <Show
          when={
            !props.loading && !props.error && !props.hasPrevPage && !props.hasNextPage
          }
        >
          <span class="text-ink-subtle text-ui-sm">
            {props.users.length === 1
              ? t("1 user")
              : t("{count} users").replace("{count}", String(props.users.length))}
          </span>
        </Show>
      </div>

      <Show when={props.error}>
        <div class="rounded-control border border-red-200 bg-red-50 p-4">
          <p class="text-red-600 text-ui-lg">{props.error}</p>
        </div>
      </Show>

      <Show when={props.loading}>
        <div class="space-y-3xs">
          <For each={[0, 1, 2, 3, 4]}>
            {() => <div class="h-11 animate-pulse rounded-control bg-skeleton" />}
          </For>
        </div>
      </Show>

      <Show when={!props.loading && !props.error && props.users.length === 0}>
        <div class="rounded-card border border-line-strong border-dashed p-l text-center">
          <p class="text-ink-muted">{t("No accounts have signed in yet.")}</p>
        </div>
      </Show>

      <Show when={!props.loading && props.users.length > 0}>
        <div class="overflow-x-auto rounded-control border border-line">
          <table class="w-full table-fixed text-ui-lg max-md:min-w-[34rem]">
            <thead class="bg-surface-sunken">
              <tr>
                <th class="w-[45%] px-4 py-2.5 text-left font-medium text-ink-subtle text-ui-sm uppercase tracking-wide">
                  {t("User")}
                </th>
                <th class="w-[37%] px-4 py-2.5 text-left font-medium text-ink-subtle text-ui-sm uppercase tracking-wide">
                  {t("Groups")}
                </th>
                <th class="w-[18%] px-4 py-2.5 text-right font-medium text-ink-subtle text-ui-sm uppercase tracking-wide">
                  {t("Joined")}
                </th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              <For each={props.users}>
                {(user) => (
                  <tr class="hover:bg-surface-sunken">
                    <td class="px-4 py-2.5">
                      <div class="flex items-center gap-3">
                        <vektor-avatar
                          size="28"
                          attr:user-id={user.id}
                          prop:user={user}
                        />
                        <div class="min-w-0">
                          <div class="truncate font-medium text-ink">
                            {user.name}
                          </div>
                          <div class="truncate text-ink-subtle text-ui-sm">
                            {user.email}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td class="px-4 py-2.5">
                      <Show
                        when={user.groups.length > 0}
                        fallback={<span class="text-ink-subtle">—</span>}
                      >
                        <div class="flex flex-wrap gap-5xs">
                          <For each={user.groups}>
                            {(group) => (
                              <span class="rounded-sm bg-surface-sunken px-4xs py-6xs text-ink-muted text-ui-sm">
                                {group}
                              </span>
                            )}
                          </For>
                        </div>
                      </Show>
                    </td>
                    <td class="whitespace-nowrap px-4 py-2.5 text-right text-ink-muted">
                      {user.joined}
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>

        <PagerCursor
          class="mt-3xs"
          hasPrevPage={props.hasPrevPage ?? false}
          hasNextPage={props.hasNextPage ?? false}
          disabled={props.paging}
          onPrev={props.onPrev}
          onNext={props.onNext}
        />
      </Show>
    </div>
  );
}
