import { createMemo, createSignal, For, Show } from "solid-js";
import type { Space } from "#api/client.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { NativeApp, NativeMount } from "#utils/nativeApp.ts";
import { Button } from "./Button.tsx";
import { FilterSelect, type FilterSelectOption } from "./FilterSelect.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";

interface Props {
  app: NativeApp;
  spaces: Space[];
  currentSpaceId: string | null;
  mounts: NativeMount[];
  error: string | null;
  onMount: (space: Space, writable: boolean) => void;
  onAuthorize: (mount: NativeMount) => void;
  onUnmount: (spaceId: string) => void;
  onReveal: (spaceId: string) => void;
}

export function DesktopAppPreferences(props: Props) {
  const t = useTranslation();
  const available = createMemo(() =>
    props.spaces.filter((space) => !props.mounts.some((m) => m.spaceId === space.id)),
  );
  const label = (space: Space) =>
    props.spaces.some((other) => other !== space && other.name === space.name)
      ? `${space.name} (${space.slug})`
      : space.name;
  const [picked, setPicked] = createSignal<string | null>(null);
  const selected = createMemo(() => {
    const id = picked() ?? props.currentSpaceId;
    return available().find((space) => space.id === id) ?? available()[0];
  });
  const [writable, setWritable] = createSignal(false);
  const availableOptions = createMemo<FilterSelectOption[]>(() =>
    available().map((option) => ({ value: option.id, label: label(option) })),
  );
  const nameOf = (mount: NativeMount) =>
    props.spaces.find((space) => space.id === mount.spaceId)?.name ?? mount.spaceSlug;

  return (
    <div class="flex flex-1 flex-col gap-6">
      <section class="flex flex-col gap-3">
        <div>
          <h3 class="font-semibold text-ink text-ui-lg">{t("Mounted spaces")}</h3>
          <p class="mt-0.5 text-ink-subtle text-ui-sm">
            {t("Show a space's files as a folder in Finder, grouped by document.")}
          </p>
        </div>

        <Show when={props.error}>
          <div class="form-error">{props.error}</div>
        </Show>

        <Show when={props.mounts.length > 0}>
          <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface-sunken/40">
            <For each={props.mounts}>
              {(mount) => (
                <div class="flex items-center justify-between gap-4 px-3.5 py-3">
                  <div class="min-w-0 flex-1">
                    <div class="flex flex-wrap items-center gap-2">
                      <span class="truncate font-medium text-ink text-ui">
                        {nameOf(mount)}
                      </span>
                      <span class="shrink-0 rounded-pill border border-line bg-surface px-2 py-px font-medium text-ink-muted text-ui-xs">
                        {mount.writable ? t("Editable") : t("Read-only")}
                      </span>
                    </div>
                    <p class="mt-0.5 truncate text-ink-subtle text-ui-sm">
                      <Show when={mount.status === "mounted"}>
                        <span class="font-mono text-ui-xs">{mount.path}</span>
                      </Show>
                      <Show when={mount.status === "mounting"}>{t("Mounting…")}</Show>
                      <Show when={mount.status === "unmounting"}>{t("Unmounting…")}</Show>
                      <Show when={mount.status === "needs-credentials"}>
                        {t("The app needs an access token for this space.")}
                      </Show>
                    </p>
                    <Show when={mount.error}>
                      <p class="mt-0.5 text-danger-text text-ui-xs">{mount.error}</p>
                    </Show>
                  </div>
                  <div class="flex shrink-0 items-center gap-3">
                    <Show when={mount.status === "mounted"}>
                      <button
                        type="button"
                        class="button-link text-ui-sm"
                        onClick={() => props.onReveal(mount.spaceId)}
                      >
                        {t("Show in Finder")}
                      </button>
                    </Show>
                    <Show when={mount.status === "needs-credentials"}>
                      <Button
                        size="small"
                        text={t("Create token and mount")}
                        onClick={() => props.onAuthorize(mount)}
                      />
                    </Show>
                    <Show when={mount.status === "failed"}>
                      <button
                        type="button"
                        class="button-link text-ui-sm"
                        onClick={() => props.onAuthorize(mount)}
                      >
                        {t("Retry with a new token")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="button-link button-link-muted text-ui-sm"
                      disabled={
                        mount.status === "mounting" || mount.status === "unmounting"
                      }
                      onClick={() => props.onUnmount(mount.spaceId)}
                    >
                      {mount.status === "mounted" ? t("Unmount") : t("Remove")}
                    </button>
                  </div>
                </div>
              )}
            </For>
          </div>
        </Show>

        <Show
          when={selected()}
          fallback={
            <Show when={props.mounts.length === 0}>
              <div class="rounded-card border border-line border-dashed px-6 py-8 text-center text-ink-subtle text-ui-sm">
                {t("No spaces to mount.")}
              </div>
            </Show>
          }
        >
          {(space) => (
            <div class="flex flex-wrap items-center gap-3">
              <FilterSelect
                ariaLabel={t("Space")}
                class="min-w-[10rem] flex-1"
                value={space().id}
                options={availableOptions()}
                onChange={setPicked}
              />
              <SwitchToggle
                label={t("Editable")}
                value={writable()}
                onInput={setWritable}
              />
              <Button
                text={t("Mount")}
                onClick={() => props.onMount(space(), writable())}
              />
            </div>
          )}
        </Show>
      </section>

      <div class="mt-auto flex items-center justify-between gap-4 border-line border-t pt-4">
        <span class="text-ink-subtle text-ui-sm">{t("Version")}</span>
        <span class="font-mono text-ink-muted text-ui-xs">
          {props.app.version} · {props.app.platform}
        </span>
      </div>
    </div>
  );
}
