import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { isNoAuthMode } from "#config";
import { authClient } from "#composeables/auth-client.ts";
import { useCosmetics } from "#composeables/useCosmetics.ts";
import { useIsMobile } from "#composeables/useIsMobile.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import {
  applyThemePreference,
  getStoredThemePreference,
} from "#utils/themePreference.ts";
import "./AvatarElement.ts";
import "@atrium-ui/elements/popover";
import { useTranslation } from "#composeables/useTranslation.ts";
import { Button } from "./Button.tsx";
import { Icon } from "./Icon.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";
import { SpaceSwitcher } from "./SpaceSwitcher.tsx";
import {
  type PreferenceSectionItem,
  type PreferencesSection,
  preferenceSections,
  UserPreferencesPanel,
} from "./UserPreferencesPanel.tsx";
import { UserPreferencesDialog } from "./UserPreferencesDialog.tsx";
import { useToast } from "#composeables/useToast.ts";

export function UserProfile(props: { variant?: "sidebar" | "dock" }) {
  const t = useTranslation();
  const isDock = () => props.variant === "dock";
  const isMobile = useIsMobile();

  const profileUser = useUserProfile();
  const { currentSpace } = useSpace();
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
  const [mobileSection, setMobileSection] = createSignal<
    "spaces" | PreferencesSection | null
  >(null);
  const [mobileNavDirection, setMobileNavDirection] = createSignal<
    "forward" | "back"
  >("forward");

  function openMobilePage(section: "spaces" | PreferencesSection) {
    setMobileNavDirection("forward");
    setMobileSection(section);
  }

  function closeMobilePage() {
    setMobileNavDirection("back");
    setMobileSection(null);
  }

  function sectionLabel(section: PreferencesSection) {
    const entry = sections().find((item) => item.id === section);
    return entry ? t(entry.label) : t("Preferences");
  }

  function dismissPopover(target: EventTarget | null) {
    (target as Element | null)?.dispatchEvent(
      new CustomEvent("exit", { bubbles: true }),
    );
  }

  function openPreferences(
    event: MouseEvent,
    section: PreferencesSection,
  ) {
    if (isMobile()) {
      openMobilePage(section);
      return;
    }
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
    if (isDock()) return;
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
      <a-popover-trigger
        class={
          isDock() ? "group relative z-10 block" : "group relative z-10 block max-md:w-full"
        }
      >
        {}
        <button
          slot="trigger"
          type="button"
          class={
            isDock()
              ? "flex h-11 w-11 items-center justify-center rounded-full transition-colors hover:bg-surface-hover active:bg-surface-active"
              : "focus-ring mx-1.5 my-1 flex items-center gap-3xs overflow-visible rounded-full max-md:w-[calc(100%-2*var(--spacing-4xs))] max-md:rounded-control @max-rail:mx-0 @max-rail:my-0.5"
          }
          aria-label={isDock() ? t("Profile") : undefined}
        >
          <Show
            when={isDock()}
            fallback={
              <>
                <vektor-avatar prop:user={user()} />
                <span class="min-w-0 flex-1 truncate text-left font-medium text-ink text-ui md:hidden">
                  {user()?.name || t("Anonymous User")}
                </span>
                <Icon
                  class="h-4 w-4 flex-none text-ink-subtle md:hidden"
                  name="chevron-right-thin"
                />
              </>
            }
          >
            <vektor-avatar size="28" prop:user={user()} />
          </Show>
        </button>

        {}
        <a-popover
          class="group popover-sheet"
          placements="top-start"
          on:exit={() => {
            setMobileNavDirection("back");
            setMobileSection(null);
          }}
        >
          <div class="w-[300px] max-w-[calc(100vw-2rem)] max-md:w-full max-md:max-w-none">
            <div class="relative origin-bottom-left scale-95 overflow-hidden rounded-panel surface-menu opacity-0 transition-[scale,opacity] duration-150 ease-out group-[[enabled]]:scale-100 group-[[enabled]]:opacity-100 max-md:w-full max-md:bg-surface max-md:shadow-none">
              <Show
                when={isMobile() ? mobileSection() : null}
                fallback={
                  <div
                    class="profile-sheet-view"
                    data-direction={mobileNavDirection()}
                  >
                    <div class="space-y-0.5 p-1.5">
                      <Show when={isMobile()}>
                        <button
                          type="button"
                          onClick={() => openMobilePage("spaces")}
                          class="menu-item"
                        >
                          <div
                            class="flex h-6 w-6 items-center justify-center overflow-hidden rounded-sm"
                            classList={{
                              "bg-primary-500": !currentSpace()?.preferences?.logoSvg,
                            }}
                            style={
                              currentSpace()?.preferences?.logoSvg
                                ? undefined
                                : {
                                    "background-color":
                                      currentSpace()?.preferences?.brandColor,
                                  }
                            }
                          >
                            <SpaceLogo
                              logoSvg={currentSpace()?.preferences?.logoSvg}
                              class="block object-contain"
                              fallbackClass="text-white [&>svg]:w-4 [&>svg]:h-4 [&>svg]:object-contain"
                            />
                          </div>
                          <span class="min-w-0 flex-1 truncate font-medium text-ink">
                            {currentSpace()?.name || t("Spaces")}
                          </span>
                          <Icon
                            class="h-3.5 w-3.5 flex-none text-ink-subtle"
                            name="chevron-right-thin"
                          />
                        </button>
                      </Show>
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
                }
              >
                {(section) => (
                  <div
                    class="profile-sheet-view flex flex-col"
                    data-direction={mobileNavDirection()}
                  >
                    <div class="sticky top-0 z-10 grid grid-cols-[1fr_auto_1fr] items-center gap-2 bg-surface px-2 pt-1 pb-2">
                      <Button
                        variant="ghost"
                        icon="chevron-left-large"
                        text={t("Back")}
                        onClick={closeMobilePage}
                        class="h-11 justify-self-start px-2.5"
                      />
                      <h2 class="min-w-0 truncate text-center font-semibold text-ink text-ui-lg">
                        {section() === "spaces"
                          ? t("Spaces")
                          : sectionLabel(section() as PreferencesSection)}
                      </h2>
                      <span aria-hidden="true" />
                    </div>
                    <div class="px-2 py-3">
                      <Show
                        when={section() === "spaces"}
                        fallback={
                          <UserPreferencesPanel
                            section={section() as PreferencesSection}
                          />
                        }
                      >
                        <SpaceSwitcher variant="sheet" />
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            </div>
          </div>
        </a-popover>
      </a-popover-trigger>

      <UserPreferencesDialog
        show={preferencesOpen() && !isMobile()}
        sections={sections()}
        section={preferencesSection()}
        onSectionChange={setPreferencesSection}
        onUpdateShow={setPreferencesOpen}
      />
    </>
  );
}
