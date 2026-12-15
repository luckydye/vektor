import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { isNoAuthMode } from "#config";
import { authClient } from "#composeables/auth-client.ts";
import { useCosmetics } from "#composeables/useCosmetics.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import {
  applyThemePreference,
  getStoredThemePreference,
} from "#utils/themePreference.ts";
import "./AvatarElement.ts";
import "@atrium-ui/elements/popover";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Icon } from "./Icon.tsx";
import {
  type PreferenceSectionItem,
  type PreferencesSection,
  preferenceSections,
} from "./UserPreferencesPanel.tsx";
import { UserPreferencesDialog } from "./UserPreferencesDialog.tsx";
import { useToast } from "#composeables/useToast.ts";

export function UserProfile() {
  const t = useTranslation();

  const profileUser = useUserProfile();
  const { appearance } = useCosmetics();
  applyThemePreference(getStoredThemePreference());

  const user = createMemo(() => {
    const resolved = profileUser();
    return resolved ? { ...resolved, appearance: appearance() } : undefined;
  });

  const [preferencesOpen, setPreferencesOpen] = createSignal(false);
  const [preferencesSection, setPreferencesSection] =
    createSignal<PreferencesSection>("general");
  // Filled after mount: the sections depend on the native app shell, which the server can't see.
  const [sections, setSections] = createSignal<PreferenceSectionItem[]>([]);

  function dismissPopover(target: EventTarget | null) {
    (target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
  }

  function openPreferences(
    event: MouseEvent,
    section: PreferencesSection,
  ) {
    setPreferencesSection(section);
    setPreferencesOpen(true);
    dismissPopover(event.currentTarget);
  }

  async function handleLogout(event: MouseEvent) {
    const { data, error } = await authClient.signOut();
    if (error) {
      useToast().error(`${t("Sign out failed")}: ${error.message ?? error.statusText}`);
      return;
    }
    (event.target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
    const issuerLogout = data && "url" in data ? String(data.url) : undefined;
    if (issuerLogout) {
      window.location.assign(issuerLogout);
      return;
    }
    window.location.reload();
  }

  onMount(() => {
    setSections(preferenceSections());
    const url = new URL(window.location.href);
    const integration = url.searchParams.get("integration");
    const status = url.searchParams.get("status");
    if (!integration || !status) return;

    if (status === "connected") {
      useToast().success(
        t("{provider} connected successfully").replace("{provider}", integration),
      );
    } else {
      useToast().error(url.searchParams.get("message") || t("Integration OAuth failed"));
    }

    for (const name of ["integration", "status", "message"])
      url.searchParams.delete(name);
    history.replaceState(history.state, "", url);
  });

  return (
    <>
      <a-popover-trigger class="group relative z-10 block max-md:w-full">
        {}
        <button
          slot="trigger"
          type="button"
          class="focus-ring mx-1.5 my-1 flex items-center gap-3xs overflow-visible rounded-full max-md:w-[calc(100%-2*var(--spacing-4xs))] max-md:rounded-control @max-rail:mx-0 @max-rail:my-0.5"
        >
          <vektor-avatar prop:user={user()} />
          <span class="min-w-0 flex-1 truncate text-left font-medium text-ink text-ui md:hidden">
            {user()?.name || t("Anonymous User")}
          </span>
          <Icon
            class="h-4 w-4 flex-none text-ink-subtle md:hidden"
            name="chevron-right-thin"
          />
        </button>

        {}
        <a-popover class="group popover-sheet" placements="top-start">
          <div class="w-[300px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-panel surface-menu opacity-0 transition-opacity duration-150 ease-out group-[[enabled]]:opacity-100 max-md:w-full max-md:max-w-none max-md:overflow-visible max-md:rounded-none max-md:bg-surface">
            <div class="relative origin-bottom-left scale-95 rounded-panel transition-[scale] duration-150 group-[[enabled]]:scale-100 max-md:w-full">
              <div class="space-y-0.5 p-1.5">
                <For each={sections()}>
                  {(section) => (
                    <button
                      type="button"
                      onClick={(event) => openPreferences(event, section.id)}
                      class="menu-item"
                    >
                      <Icon class="h-4 w-4 flex-none" name={section.icon} />
                      <span>{t(section.label)}</span>
                    </button>
                  )}
                </For>
                <a
                  href="https://github.com/luckydye/vektor"
                  class="menu-item"
                  onClick={(event) => dismissPopover(event.currentTarget)}
                >
                  <Icon class="h-4 w-4 flex-none" name="source-code" />
                  <span>{t("Source")}</span>
                </a>
                {}
                <Show when={!isNoAuthMode()}>
                  <button
                    type="button"
                    onClick={handleLogout}
                    class="menu-item menu-item-danger"
                  >
                    <Icon class="h-4 w-4 flex-none" name="sign-out" />
                    <span>{t("Sign Out")}</span>
                  </button>
                </Show>
              </div>

              <div class="border-line border-t p-4">
                <div class="flex items-center gap-3">
                  <div class="min-w-0 flex-1">
                    <p class="truncate font-medium text-ink text-ui">
                      {user()?.name || t("Anonymous User")}
                    </p>
                    <p class="truncate text-ink-subtle text-ui-sm">
                      {user()?.email || t("No email")}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </a-popover>
      </a-popover-trigger>

      <UserPreferencesDialog
        show={preferencesOpen()}
        sections={sections()}
        section={preferencesSection()}
        onSectionChange={setPreferencesSection}
        onUpdateShow={setPreferencesOpen}
      />
    </>
  );
}
