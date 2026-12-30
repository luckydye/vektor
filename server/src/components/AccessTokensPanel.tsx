import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  on,
  Show,
  Switch,
} from "solid-js";
import type { PersonalAccessToken, Space } from "#api/client.ts";
import type {
  CreatedPersonalToken,
  CreatePersonalTokenInput,
} from "#composeables/usePersonalAccessTokens.ts";
import { useLocale, useTranslation } from "#composeables/useTranslation.ts";
import {
  type AccessTokenStatus,
  roleBadgeClass,
  roleLabel,
  tokenRole,
  tokenStatus,
  tokenStatusClass,
} from "#utils/accessToken.ts";
import { formatAbsoluteDate } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { FilterSelect, type FilterSelectOption } from "./FilterSelect.tsx";
import { Icon } from "./Icon.tsx";

interface Props {
  tokens: PersonalAccessToken[];
  spaces: Space[];
  defaultSpaceId: string | null;
  isLoading: boolean;
  isCreating: boolean;
  pendingTokenId: string | null;
  createdToken: CreatedPersonalToken | null;
  error: string | null;
  isFormOpen: boolean;
  onOpenForm: () => void;
  onCloseForm: () => void;
  onCreate: (input: CreatePersonalTokenInput) => Promise<boolean>;
  onDismissCreatedToken: () => void;
  onRevoke: (token: PersonalAccessToken) => void;
  onDelete: (token: PersonalAccessToken) => void;
}

export function AccessTokensPanel(props: Props) {
  const t = useTranslation();
  const lang = useLocale();

  const expiryOptions = (): { days: number | null; label: string }[] => [
    { days: 30, label: t("30 days") },
    { days: 90, label: t("90 days") },
    { days: 365, label: t("1 year") },
    { days: null, label: t("No expiration") },
  ];

  const statusLabel = (status: AccessTokenStatus): string =>
    ({ Active: t("Active"), Expired: t("Expired"), Revoked: t("Revoked") })[status];

  const [name, setName] = createSignal("");
  const [spaceId, setSpaceId] = createSignal("");
  const [expiresInDays, setExpiresInDays] = createSignal<number | null>(30);
  const [copied, setCopied] = createSignal(false);

  const selectedSpace = createMemo(() =>
    props.spaces.find((space) => space.id === spaceId()),
  );

  const spaceOptions = createMemo<FilterSelectOption[]>(() => {
    const duplicateNames = new Set(
      props.spaces
        .map((space) => space.name)
        .filter((spaceName, index, list) => list.indexOf(spaceName) !== index),
    );
    return props.spaces.map((space) => ({
      value: space.id,
      label: space.name,
      description: duplicateNames.has(space.name) ? space.slug : undefined,
    }));
  });

  const view = createMemo<"form" | "created" | "list">(() => {
    if (props.isFormOpen) return "form";
    return props.createdToken ? "created" : "list";
  });

  createEffect(
    on(
      () => props.isFormOpen,
      (open) => {
        if (!open) return;
        setName("");
        setSpaceId(props.defaultSpaceId ?? props.spaces[0]?.id ?? "");
        setExpiresInDays(30);
      },
    ),
  );

  async function submitForm(event: Event) {
    event.preventDefault();
    setCopied(false);
    const created = await props.onCreate({
      name: name(),
      spaceId: spaceId(),
      expiresInDays: expiresInDays(),
    });
    if (created) props.onCloseForm();
  }

  async function copyToken() {
    const value = props.createdToken?.token;
    if (!value) return;
    await navigator.clipboard.writeText(value);
    setCopied(true);
  }

  function tokenSubtitle(token: PersonalAccessToken): string {
    const used = token.lastUsedAt
      ? t("Last used {date}").replace(
          "{date}",
          formatAbsoluteDate(token.lastUsedAt, lang),
        )
      : t("Never used");
    const expiry = token.expiresAt
      ? t("Expires {date}").replace("{date}", formatAbsoluteDate(token.expiresAt, lang))
      : null;
    return [token.spaceName, used, expiry].filter(Boolean).join(" · ");
  }

  return (
    <section class="flex flex-1 flex-col">
      <Show when={props.error}>
        <div class="form-error mb-4">{props.error}</div>
      </Show>

      <Switch>
        <Match when={view() === "form"}>
          <form
            onSubmit={(event) => void submitForm(event)}
            class="flex flex-1 flex-col gap-4"
          >
            <div>
              <h3 class="font-semibold text-ink text-ui-lg">{t("New token")}</h3>
              <p class="mt-0.5 text-ink-subtle text-ui-sm">
                {t("The token carries your own role on the space and nothing more.")}
              </p>
            </div>

            <div class="grid grid-cols-1 gap-3 min-[480px]:grid-cols-[1.4fr_1fr]">
              <div>
                <label for="personal-token-name" class="form-label">
                  {t("Name")}
                </label>
                <input
                  id="personal-token-name"
                  value={name()}
                  onInput={(event) => setName(event.currentTarget.value)}
                  type="text"
                  required
                  autofocus
                  placeholder={t("e.g. Laptop CLI")}
                  class="form-control py-1.5 text-ui"
                />
              </div>
              <div>
                <div class="mb-1.5 flex items-center justify-between gap-2">
                  <label
                    for="personal-token-space"
                    class="block font-medium text-ink text-ui-sm"
                  >
                    {t("Space")}
                  </label>
                  <Show when={selectedSpace()?.userRole}>
                    {(role) => (
                      <span
                        class={`rounded-pill px-1.5 py-px font-medium text-ui-xs ${roleBadgeClass(role())}`}
                      >
                        {roleLabel(role(), lang)}
                      </span>
                    )}
                  </Show>
                </div>
                <FilterSelect
                  id="personal-token-space"
                  value={spaceId()}
                  options={spaceOptions()}
                  onChange={setSpaceId}
                />
              </div>
            </div>

            <fieldset>
              <legend class="form-label">{t("Expiration")}</legend>
              <div class="grid grid-cols-2 gap-1 rounded-control border border-line bg-surface-sunken p-1 min-[480px]:grid-cols-4">
                <For each={expiryOptions()}>
                  {(option) => {
                    const active = () => expiresInDays() === option.days;
                    return (
                      <button
                        type="button"
                        aria-pressed={active()}
                        onClick={() => setExpiresInDays(option.days)}
                        class="h-7 cursor-pointer rounded-[6px] px-2 font-medium text-ui-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        classList={{
                          "bg-surface text-ink shadow-e1": active(),
                          "text-ink-muted hover:text-ink": !active(),
                        }}
                      >
                        {option.label}
                      </button>
                    );
                  }}
                </For>
              </div>
            </fieldset>

            <div class="sticky bottom-0 mt-auto flex items-center justify-end gap-2 border-line border-t bg-surface pt-4">
              <Button
                variant="ghost"
                text={t("Cancel")}
                onClick={() => props.onCloseForm()}
              />
              <Button
                type="submit"
                disabled={props.isCreating}
                text={props.isCreating ? t("Creating…") : t("Create token")}
              />
            </div>
          </form>
        </Match>

        <Match when={view() === "created"}>
          <div class="rounded-card border border-success-line bg-success-soft p-4">
            <p class="font-medium text-success-text text-ui">
              {t("Copy your token now — it is never shown again.")}
            </p>
            <div class="mt-3 flex items-center gap-2">
              <code class="min-w-0 flex-1 select-all break-all rounded-control border border-success-line bg-surface px-3 py-2 font-mono text-ink text-ui-sm">
                {props.createdToken?.token}
              </code>
              <Button
                size="small"
                variant="secondary"
                icon="copy"
                text={copied() ? t("Copied!") : t("Copy")}
                onClick={() => void copyToken()}
              />
            </div>
            <p class="mt-3 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-ink-muted text-ui-sm">
              <span>{t("Space ID, which callers name along with the token:")}</span>
              <code class="select-all rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono text-ink text-ui-xs">
                {props.createdToken?.spaceId}
              </code>
            </p>
            <div class="mt-4 flex justify-end">
              <Button
                size="small"
                text={t("Done")}
                onClick={() => {
                  props.onDismissCreatedToken();
                  setCopied(false);
                }}
              />
            </div>
          </div>
        </Match>

        <Match when={view() === "list"}>
          <Show
            when={!props.isLoading}
            fallback={
              <div class="divide-y divide-line">
                <For each={[0, 1, 2]}>
                  {() => (
                    <div class="space-y-2 py-3.5 first:pt-1">
                      <div class="h-3.5 w-1/3 animate-pulse rounded bg-skeleton" />
                      <div class="h-3 w-1/2 animate-pulse rounded bg-skeleton" />
                    </div>
                  )}
                </For>
              </div>
            }
          >
            <Show
              when={props.tokens.length > 0}
              fallback={
                <div class="flex flex-1 flex-col items-center justify-center rounded-card border border-line border-dashed px-6 py-10 text-center">
                  <div class="flex h-10 w-10 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                    <Icon class="h-5 w-5" name="lock-element" />
                  </div>
                  <p class="mt-3 font-medium text-ink text-ui">
                    {props.spaces.length === 0
                      ? t("Join a space to create an access token.")
                      : t("No access tokens yet.")}
                  </p>
                  <Show when={props.spaces.length > 0}>
                    <p class="mt-1 max-w-sm text-ink-subtle text-ui-sm">
                      {t(
                        "Tokens let the CLI and the API act as you. Treat them like passwords.",
                      )}
                    </p>
                    <div class="mt-4">
                      <Button
                        size="small"
                        icon="add"
                        text={t("New token")}
                        onClick={() => props.onOpenForm()}
                      />
                    </div>
                  </Show>
                </div>
              }
            >
              <div class="mb-3 flex items-center justify-between gap-4">
                <p class="min-w-0 text-ink-subtle text-ui-sm">
                  {t(
                    "Tokens let the CLI and the API act as you. Treat them like passwords.",
                  )}
                </p>
                <Show when={props.spaces.length > 0}>
                  <Button
                    size="small"
                    icon="add"
                    text={t("New token")}
                    onClick={() => props.onOpenForm()}
                  />
                </Show>
              </div>

              <div class="divide-y divide-line">
                <For each={props.tokens}>
                  {(token) => {
                    const status = () => tokenStatus(token);
                    const inactive = () => status() !== "Active";
                    const role = () => tokenRole(token);

                    return (
                      <div class="group flex items-center justify-between gap-4 py-3 first:pt-1 last:pb-1">
                        <div
                          class="min-w-0 flex-1"
                          classList={{ "opacity-60": inactive() }}
                        >
                          <div class="flex flex-wrap items-center gap-2">
                            <span class="truncate font-medium text-ink text-ui">
                              {token.name}
                            </span>
                            <span
                              class={`shrink-0 rounded-pill px-2 py-0.5 font-medium text-ui-xs ${roleBadgeClass(role())}`}
                            >
                              {roleLabel(role(), lang)}
                            </span>
                            <Show when={inactive()}>
                              <span
                                class={`shrink-0 rounded-pill px-2 py-0.5 font-medium text-ui-xs ${tokenStatusClass(status())}`}
                              >
                                {statusLabel(status())}
                              </span>
                            </Show>
                          </div>
                          <p class="mt-0.5 truncate text-ink-subtle text-ui-sm">
                            {tokenSubtitle(token)}
                          </p>
                        </div>
                        <div
                          class="flex shrink-0 items-center gap-3 transition-opacity max-md:opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-within:opacity-100"
                          classList={{
                            "md:opacity-100": props.pendingTokenId === token.id,
                          }}
                        >
                          <Show when={!token.revokedAt}>
                            <button
                              type="button"
                              disabled={props.pendingTokenId === token.id}
                              onClick={() => props.onRevoke(token)}
                              class="button-link button-link-danger text-ui-sm"
                            >
                              {t("Revoke")}
                            </button>
                          </Show>
                          <button
                            type="button"
                            disabled={props.pendingTokenId === token.id}
                            onClick={() => props.onDelete(token)}
                            class="button-link button-link-muted text-ui-sm"
                          >
                            {t("Delete")}
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Show>
          </Show>
        </Match>
      </Switch>
    </section>
  );
}
