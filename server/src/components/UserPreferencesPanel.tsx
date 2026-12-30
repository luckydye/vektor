import "@atrium-ui/elements/color-picker";
import "@atrium-ui/elements/popover";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onMount,
  Show,
} from "solid-js";
import { isPermission } from "#acl/permissions.ts";
import {
  api,
  type OAuthIntegrationConnection,
  type OAuthIntegrationProvider,
  type PersonalAccessToken,
} from "#api/client.ts";
import { useQueryClient } from "#composeables/query.ts";
import { useCanvasCursorColor } from "#composeables/useCanvasCursorColor.ts";
import { useCosmetics } from "#composeables/useCosmetics.ts";
import { useDesktopMounts } from "#composeables/useDesktopMounts.ts";
import { confirmDialog } from "#composeables/useDialogs.ts";
import { integrationsQueryKey } from "#composeables/useIntegrationAIModel.ts";
import { usePersonalAccessTokens } from "#composeables/usePersonalAccessTokens.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import { useUserProfileEditor } from "#composeables/useUserProfileEditor.ts";
import { isNoAuthMode } from "#config";
import {
  ASSISTANT_VOICE_PREFERENCE,
  assistantVoiceOptions,
  DEFAULT_ASSISTANT_VOICE,
  isAssistantVoiceId,
} from "#speech/assistantVoices.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import type { TranslationKey } from "#utils/lang.ts";
import { desktopApp, mobileApp } from "#utils/nativeApp.ts";
import {
  applyThemePreference,
  getStoredThemePreference,
  storeThemePreference,
  type ThemePreference,
} from "#utils/themePreference.ts";
import { AccessTokensPanel } from "./AccessTokensPanel.tsx";
import { Button } from "./Button.tsx";
import { CosmeticsPanel } from "./CosmeticsPanel.tsx";
import { DesktopAppPreferences } from "./DesktopAppPreferences.tsx";
import { FilterSelect, type FilterSelectOption } from "./FilterSelect.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { MobileAppPreferences } from "./MobileAppPreferences.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";
import { UserProfileSettings } from "./UserProfileSettings.tsx";

interface Props {
  section: PreferencesSection;
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (updateCallback: () => void | Promise<void>) => void;
};

const sections = [
  { id: "general", label: "Preferences", icon: "preferences" },
  { id: "integrations", label: "Connections", icon: "extension" },
  { id: "tokens", label: "Access Tokens", icon: "lock-element" },
  { id: "desktop", label: "Desktop App", icon: "presentation" },
  { id: "mobile", label: "Mobile App", icon: "presentation" },
] as const satisfies { id: string; label: TranslationKey; icon: IconName }[];

export type PreferencesSection = (typeof sections)[number]["id"];

const app = desktopApp();

export type PreferenceSectionItem = (typeof sections)[number];

/** Depends on the native app shell, so it differs between server and client: call after mount. */
export function preferenceSections(): PreferenceSectionItem[] {
  return sections.filter((section) => {
    if (section.id === "desktop") return Boolean(desktopApp());
    if (section.id === "mobile") return Boolean(mobileApp());
    return true;
  });
}

const themeOptions: {
  value: ThemePreference;
  label: TranslationKey;
  swatchClass: string;
}[] = [
  {
    value: "system",
    label: "System",
    swatchClass:
      "bg-[linear-gradient(135deg,#ffffff_0%,#ffffff_48%,#222222_52%,#222222_100%)]",
  },
  { value: "light", label: "Light", swatchClass: "bg-[#fff5b8]" },
  { value: "dark", label: "Dark", swatchClass: "bg-[#252525]" },
];

export function UserPreferencesPanel(props: Props) {
  const t = useTranslation();

  const [themePreference, setThemePreference] = createSignal<ThemePreference>("system");
  const currentUser = useUserProfile();
  const profileEditor = useUserProfileEditor();
  const {
    inventory: cosmeticInventory,
    loadout: cosmeticLoadout,
    appearance: cosmeticAppearance,
    equip: equipCosmetic,
  } = useCosmetics();
  const editableUser = createMemo(() => {
    const resolved = currentUser();
    return resolved ? { ...resolved, appearance: cosmeticAppearance() } : undefined;
  });
  const { cursorColorOverride, setCursorColor, clearCursorColor } =
    useCanvasCursorColor();
  const automaticCursorColor = createMemo(() => getAvatarColor(currentUser()?.id));
  const cursorColor = createMemo(() => cursorColorOverride() ?? automaticCursorColor());
  const isAutomaticCursorColor = createMemo(() => cursorColorOverride() === null);

  const [integrationConnections, setIntegrationConnections] = createSignal<
    OAuthIntegrationConnection[]
  >([]);
  const [isLoadingIntegrations, setIsLoadingIntegrations] = createSignal(false);
  const [integrationsError, setIntegrationsError] = createSignal<string | null>(null);
  const [connectingProvider, setConnectingProvider] =
    createSignal<OAuthIntegrationProvider | null>(null);
  const [disconnectingProvider, setDisconnectingProvider] =
    createSignal<OAuthIntegrationProvider | null>(null);
  const [pastingProvider, setPastingProvider] =
    createSignal<OAuthIntegrationProvider | null>(null);
  const [pastedAddress, setPastedAddress] = createSignal("");
  const [aiModels, setAIModels] = createSignal<Record<string, string[]>>({});
  const [updatingModelProvider, setUpdatingModelProvider] =
    createSignal<OAuthIntegrationProvider | null>(null);
  const [spaceNotificationsMuted, setSpaceNotificationsMuted] = createSignal(false);
  const [isLoadingNotificationPreference, setIsLoadingNotificationPreference] =
    createSignal(false);
  const [isUpdatingNotificationPreference, setIsUpdatingNotificationPreference] =
    createSignal(false);
  const [notificationPreferenceError, setNotificationPreferenceError] = createSignal<
    string | null
  >(null);
  const [assistantVoice, setAssistantVoice] = createSignal<string>(
    DEFAULT_ASSISTANT_VOICE,
  );
  const [isUpdatingAssistantVoice, setIsUpdatingAssistantVoice] = createSignal(false);
  const [assistantVoiceError, setAssistantVoiceError] = createSignal<string | null>(null);
  const { currentSpace, currentSpaceId, spaces } = useSpace();
  const accessTokens = usePersonalAccessTokens();
  const queryClient = useQueryClient();

  const tokenSpaces = createMemo(() =>
    (spaces() ?? []).filter((space) => isPermission(space.userRole)),
  );
  const [isTokenFormOpen, setIsTokenFormOpen] = createSignal(false);

  function openTokenForm() {
    accessTokens.dismissCreatedToken();
    setIsTokenFormOpen(true);
  }

  const assistantVoiceSelectOptions = createMemo<FilterSelectOption[]>(() =>
    assistantVoiceOptions.map((option) => ({
      value: option.id,
      label: t(option.label),
    })),
  );

  const aiModelOptions = (provider: OAuthIntegrationProvider): FilterSelectOption[] => [
    { value: "", label: t("Instance default") },
    ...(aiModels()[provider] ?? []).map((model) => ({ value: model, label: model })),
  ];

  const integrationCards = createMemo(() =>
    integrationConnections().map((connection) => ({
      provider: connection.provider,
      connection,
      label: connection.label,
      description: connection.description,
    })),
  );

  const applyThemePreferenceWithTransition = (preference: ThemePreference) => {
    const updateTheme = () => {
      setThemePreference(preference);
      applyThemePreference(preference);
    };
    const viewTransitionDocument = document as ViewTransitionDocument;

    if (
      !viewTransitionDocument.startViewTransition ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      updateTheme();
      return;
    }

    viewTransitionDocument.startViewTransition(updateTheme);
  };

  const chooseThemePreference = (preference: ThemePreference) => {
    storeThemePreference(preference);
    applyThemePreferenceWithTransition(preference);
  };

  const loadIntegrations = async () => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) {
      setIntegrationConnections([]);
      return;
    }

    setIsLoadingIntegrations(true);
    setIntegrationsError(null);

    try {
      const response = await api.integrations.get(spaceId);
      setIntegrationConnections(response.connections || []);
      void loadAIModels(spaceId, response.connections || []);
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Failed to load integrations"),
      );
      setIntegrationConnections([]);
    } finally {
      setIsLoadingIntegrations(false);
    }
  };

  const loadAIModels = async (
    spaceId: string,
    connections: OAuthIntegrationConnection[],
  ) => {
    const providing = connections.filter(
      (connection) => connection.connected && connection.aiModelsPath,
    );
    try {
      const lists = await Promise.all(
        providing.map(
          async (connection) =>
            [
              connection.provider,
              await api.integrations.listAIModels(spaceId, connection),
            ] as const,
        ),
      );
      setAIModels(Object.fromEntries(lists));
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Failed to load models"),
      );
    }
  };

  const handleSelectAIModel = async (
    provider: OAuthIntegrationProvider,
    aiModel: string | null,
  ) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setUpdatingModelProvider(provider);
    setIntegrationsError(null);

    try {
      await api.integrations.setAIModel(spaceId, provider, aiModel);
      queryClient.invalidateQueries({ queryKey: integrationsQueryKey(spaceId) });
      await loadIntegrations();
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Failed to update model"),
      );
    } finally {
      setUpdatingModelProvider(null);
    }
  };

  const handleFinishPastedConnect = (provider: OAuthIntegrationProvider) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setIntegrationsError(null);

    try {
      window.location.href = api.integrations.pastedCallbackUrl(
        spaceId,
        provider,
        pastedAddress(),
      );
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Integration OAuth failed"),
      );
    }
  };

  const loadNotificationPreference = async () => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) {
      setSpaceNotificationsMuted(false);
      return;
    }

    setIsLoadingNotificationPreference(true);
    setNotificationPreferenceError(null);

    try {
      const response = await api.space.getNotificationPreference(spaceId);
      setSpaceNotificationsMuted(response.muted);
    } catch (error) {
      setNotificationPreferenceError(
        error instanceof Error
          ? error.message
          : t("Failed to load notification preference"),
      );
    } finally {
      setIsLoadingNotificationPreference(false);
    }
  };

  const muteSpaceNotifications = async (muted: boolean) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId || isUpdatingNotificationPreference()) return;

    setIsUpdatingNotificationPreference(true);
    setNotificationPreferenceError(null);

    try {
      const response = await api.space.setNotificationMuted(spaceId, muted);
      setSpaceNotificationsMuted(response.muted);
    } catch (error) {
      setNotificationPreferenceError(
        error instanceof Error
          ? error.message
          : t("Failed to update notification preference"),
      );
    } finally {
      setIsUpdatingNotificationPreference(false);
    }
  };

  const loadAssistantVoice = async () => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;

    setAssistantVoiceError(null);
    try {
      const { userPreferences } = await api.space.get(spaceId);
      if (currentSpace()?.id !== spaceId || isUpdatingAssistantVoice()) return;
      const stored = userPreferences?.[ASSISTANT_VOICE_PREFERENCE];
      setAssistantVoice(isAssistantVoiceId(stored) ? stored : DEFAULT_ASSISTANT_VOICE);
    } catch (error) {
      setAssistantVoiceError(
        error instanceof Error ? error.message : t("Failed to load assistant voice"),
      );
    }
  };

  const chooseAssistantVoice = async (voice: string) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId || isUpdatingAssistantVoice()) return;
    const previous = assistantVoice();
    setAssistantVoice(voice);
    setAssistantVoiceError(null);
    setIsUpdatingAssistantVoice(true);
    try {
      await api.space.patch(spaceId, {
        preferences: { [ASSISTANT_VOICE_PREFERENCE]: voice },
      });
    } catch (error) {
      setAssistantVoice(previous);
      setAssistantVoiceError(
        error instanceof Error ? error.message : t("Failed to update assistant voice"),
      );
    } finally {
      setIsUpdatingAssistantVoice(false);
    }
  };

  const revokeToken = async (token: PersonalAccessToken) => {
    if (
      !(await confirmDialog(
        t("Revoke this token? Anything using it stops working immediately."),
        { tone: "danger", confirmLabel: t("Revoke") },
      ))
    )
      return;
    void accessTokens.revoke(token);
  };

  const deleteToken = async (token: PersonalAccessToken) => {
    if (
      !(await confirmDialog(t("Delete this token permanently?"), {
        tone: "danger",
        confirmLabel: t("Delete"),
      }))
    )
      return;
    void accessTokens.remove(token);
  };

  const handleConnectIntegration = async (connection: OAuthIntegrationConnection) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    const provider = connection.provider;
    setConnectingProvider(provider);
    setIntegrationsError(null);

    try {
      const redirectTo = `${window.location.pathname}${window.location.search}`;
      const response = await api.integrations.connect(spaceId, provider, { redirectTo });
      if (connection.pastesRedirect) {
        window.open(response.authorizeUrl, "_blank", "noopener");
        setPastedAddress("");
        setPastingProvider(provider);
        setConnectingProvider(null);
        return;
      }
      window.location.href = response.authorizeUrl;
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Failed to start OAuth flow"),
      );
      setConnectingProvider(null);
    }
  };

  const handleDisconnectIntegration = async (provider: OAuthIntegrationProvider) => {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    if (
      !(await confirmDialog(t("Disconnect {provider}?").replace("{provider}", provider), {
        tone: "danger",
      }))
    )
      return;
    setDisconnectingProvider(provider);
    setIntegrationsError(null);

    try {
      await api.integrations.disconnect(spaceId, provider);
      queryClient.invalidateQueries({ queryKey: integrationsQueryKey(spaceId) });
      await loadIntegrations();
    } catch (error) {
      setIntegrationsError(
        error instanceof Error ? error.message : t("Failed to disconnect integration"),
      );
    } finally {
      setDisconnectingProvider(null);
    }
  };

  onMount(() => {
    const savedPreference = getStoredThemePreference();
    setThemePreference(savedPreference);
    applyThemePreference(savedPreference);

    void loadIntegrations();
    void loadNotificationPreference();
    void loadAssistantVoice();
  });

  createEffect(() => {
    if (props.section !== "tokens") return;
    setIsTokenFormOpen(false);
    void accessTokens.load();
  });

  createEffect(
    on(
      currentSpaceId,
      () => {
        void loadIntegrations();
        void loadNotificationPreference();
        void loadAssistantVoice();
      },
      { defer: true },
    ),
  );

  return (
    <div class="flex min-h-[300px] flex-col">
      {(
        {
          general: () => (
            <>
              <div class="divide-y divide-line">
                <Show when={!isNoAuthMode()}>
                  <UserProfileSettings
                    user={editableUser()}
                    isSavingName={profileEditor.isSavingName()}
                    isUploadingAvatar={profileEditor.isUploadingAvatar()}
                    isRemovingAvatar={profileEditor.isRemovingAvatar()}
                    error={profileEditor.error()}
                    onSaveName={profileEditor.saveName}
                    onUploadAvatar={profileEditor.uploadAvatar}
                    onRemoveAvatar={profileEditor.removeAvatar}
                    onClearError={profileEditor.clearError}
                  />
                </Show>
                <fieldset class="flex items-center justify-between gap-4 py-4 first:pt-0 last:pb-0">
                  <legend class="sr-only">{t("Theme")}</legend>
                  <span class="font-medium text-ink text-ui">{t("Theme")}</span>
                  <div class="flex gap-0.5 rounded-lg bg-surface-sunken p-0.5">
                    <For each={themeOptions}>
                      {(option) => (
                        <button
                          type="button"
                          aria-pressed={themePreference() === option.value}
                          onClick={() => chooseThemePreference(option.value)}
                          class="flex h-7 items-center gap-1.5 rounded-md px-2.5 font-medium text-size-small transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500"
                          classList={{
                            "text-neutral-500 hover:text-neutral-900":
                              themePreference() !== option.value,
                            "bg-background text-foreground shadow-sm":
                              themePreference() === option.value,
                          }}
                        >
                          <span
                            class={`h-3 w-3 shrink-0 rounded-full border border-neutral-300 ${option.swatchClass}`}
                          />
                          {t(option.label)}
                        </button>
                      )}
                    </For>
                  </div>
                </fieldset>

                <div class="flex items-center justify-between gap-4 py-4">
                  <span class="font-medium text-ink text-ui">{t("Cursor color")}</span>
                  <div class="flex items-center gap-3">
                    <Show when={!isAutomaticCursorColor()}>
                      <button
                        type="button"
                        onClick={clearCursorColor}
                        class="text-label text-neutral-500 transition-colors hover:text-neutral-900"
                      >
                        {t("Reset to automatic")}
                      </button>
                    </Show>
                    <a-popover-trigger>
                      <button
                        slot="trigger"
                        type="button"
                        class="-mr-2 flex items-center gap-2 rounded-lg py-1 pr-2 pl-2 text-foreground text-size-small transition-colors hover:bg-neutral-50"
                        attr:aria-label={t("Cursor color")}
                      >
                        <span
                          class="h-4 w-4 rounded-full shadow-[0_0_0_1px_rgba(128,128,128,0.4)]"
                          style={{ background: cursorColor() }}
                          aria-hidden="true"
                        />
                        {isAutomaticCursorColor() ? t("Automatic") : cursorColor()}
                      </button>
                      <a-popover class="group" placements="top-end">
                        <div class="w-max py-2 opacity-0 transition-opacity duration-100 group-[&[enabled]]:opacity-100">
                          <div class="origin-bottom-right scale-95 rounded-lg border border-neutral-100 bg-background p-2 shadow-large transition-all duration-150 group-[&[enabled]]:scale-100">
                            <a-color-picker
                              class="w-[220px]"
                              attr:value={cursorColor()}
                              on:change={(event: Event) =>
                                setCursorColor(
                                  (event.target as HTMLElement & { value: string }).value,
                                )
                              }
                            />
                          </div>
                        </div>
                      </a-popover>
                    </a-popover-trigger>
                  </div>
                </div>

                <Show when={currentSpace()?.id}>
                  <div class="flex items-center justify-between gap-4 py-4">
                    <span class="font-medium text-ink text-ui">
                      {t("Assistant voice")}
                    </span>
                    <FilterSelect
                      ariaLabel={t("Assistant voice")}
                      class="w-44"
                      value={assistantVoice()}
                      disabled={isUpdatingAssistantVoice()}
                      options={assistantVoiceSelectOptions()}
                      onChange={(voice) => void chooseAssistantVoice(voice)}
                    />
                  </div>
                  <Show when={assistantVoiceError()}>
                    <div class="pb-3 text-danger-text text-ui-sm">
                      {assistantVoiceError()}
                    </div>
                  </Show>
                </Show>

                <Show when={currentSpace()?.id && !isNoAuthMode()}>
                  <div class="flex items-center justify-between gap-4 py-4 last:pb-0">
                    <span class="font-medium text-ink text-ui">
                      {t("Mute space notifications")}
                    </span>
                    <SwitchToggle
                      value={spaceNotificationsMuted()}
                      disabled={
                        isLoadingNotificationPreference() ||
                        isUpdatingNotificationPreference()
                      }
                      ariaLabel={t("Mute space notifications")}
                      onInput={(muted) => void muteSpaceNotifications(muted)}
                    />
                  </div>
                </Show>
              </div>
              <Show when={notificationPreferenceError()}>
                <div class="mt-3 rounded-md border border-red-200 bg-red-50 p-2.5 text-red-600 text-size-small">
                  {notificationPreferenceError()}
                </div>
              </Show>
            </>
          ),

          desktop: () => (
            <Show when={app}>
              {(app) => {
                const desktopMounts = useDesktopMounts();
                return (
                  <DesktopAppPreferences
                    app={app()}
                    spaces={tokenSpaces()}
                    currentSpaceId={currentSpaceId()}
                    mounts={desktopMounts.mounts()}
                    error={desktopMounts.error()}
                    onMount={desktopMounts.mount}
                    onAuthorize={(mount) => void desktopMounts.authorize(mount)}
                    onUnmount={desktopMounts.unmount}
                    onReveal={desktopMounts.reveal}
                  />
                );
              }}
            </Show>
          ),

          mobile: () => <MobileAppPreferences />,

          tokens: () => (
            <AccessTokensPanel
              tokens={accessTokens.tokens()}
              spaces={tokenSpaces()}
              defaultSpaceId={currentSpaceId()}
              isLoading={accessTokens.isLoading()}
              isCreating={accessTokens.isCreating()}
              pendingTokenId={accessTokens.pendingTokenId()}
              createdToken={accessTokens.createdToken()}
              error={accessTokens.error()}
              isFormOpen={isTokenFormOpen()}
              onOpenForm={openTokenForm}
              onCloseForm={() => setIsTokenFormOpen(false)}
              onCreate={accessTokens.create}
              onDismissCreatedToken={accessTokens.dismissCreatedToken}
              onRevoke={revokeToken}
              onDelete={deleteToken}
            />
          ),

          integrations: () => (
            <section class="flex flex-1 flex-col">
              <Show when={integrationsError()}>
                <div class="form-error mb-4">{integrationsError()}</div>
              </Show>

              <Show
                when={currentSpace()?.id}
                fallback={
                  <div class="flex flex-1 flex-col items-center justify-center rounded-card border border-line border-dashed px-6 py-10 text-center">
                    <div class="flex h-10 w-10 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                      <Icon class="h-5 w-5" name="extension" />
                    </div>
                    <p class="mt-3 font-medium text-ink text-ui">
                      {t("Open a space to manage integrations.")}
                    </p>
                  </div>
                }
              >
                <Show
                  when={!isLoadingIntegrations() || integrationCards().length > 0}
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
                    when={integrationCards().length > 0}
                    fallback={
                      <div class="flex flex-1 flex-col items-center justify-center rounded-card border border-line border-dashed px-6 py-10 text-center">
                        <div class="flex h-10 w-10 items-center justify-center rounded-full bg-surface-sunken text-ink-subtle">
                          <Icon class="h-5 w-5" name="extension" />
                        </div>
                        <p class="mt-3 font-medium text-ink text-ui">
                          {t("Install an extension that provides an integration.")}
                        </p>
                        <p class="mt-1 max-w-sm text-ink-subtle text-ui-sm">
                          {t("Connect tools to make them available in this space.")}
                        </p>
                      </div>
                    }
                  >
                    <p class="mb-3 text-ink-subtle text-ui-sm">
                      {t("Connect tools to make them available in this space.")}
                    </p>

                    <div class="divide-y divide-line">
                      <For each={integrationCards()}>
                        {(card) => {
                          const connected = () => Boolean(card.connection?.connected);
                          const unconfigured = () =>
                            !connected() && card.connection?.configured === false;

                          return (
                            <div class="py-3 first:pt-1 last:pb-1">
                              <div class="flex items-center justify-between gap-4">
                                <div class="min-w-0 flex-1">
                                  <div class="flex flex-wrap items-center gap-2">
                                    <span class="truncate font-medium text-ink text-ui">
                                      {card.label}
                                    </span>
                                    <Show when={connected()}>
                                      <span class="shrink-0 rounded-pill bg-success-soft px-2 py-0.5 font-medium text-success-text text-ui-xs">
                                        {t("Connected")}
                                      </span>
                                    </Show>
                                    <Show when={unconfigured()}>
                                      <span class="shrink-0 rounded-pill bg-warning-soft px-2 py-0.5 font-medium text-ui-xs text-warning-text">
                                        {t("Not configured")}
                                      </span>
                                    </Show>
                                  </div>
                                  <Show when={connected() || card.description}>
                                    <p
                                      class="mt-0.5 truncate text-ink-subtle text-ui-sm"
                                      title={card.description ?? undefined}
                                    >
                                      {connected()
                                        ? `${t("Connected as")} ${card.connection.externalUsername || card.connection.externalAccountId}`
                                        : card.description}
                                    </p>
                                  </Show>
                                </div>
                                <Show
                                  when={connected()}
                                  fallback={
                                    <Button
                                      size="small"
                                      disabled={
                                        connectingProvider() === card.provider ||
                                        unconfigured()
                                      }
                                      onClick={() =>
                                        void handleConnectIntegration(card.connection)
                                      }
                                      text={
                                        connectingProvider() === card.provider
                                          ? t("Redirecting…")
                                          : t("Connect")
                                      }
                                    />
                                  }
                                >
                                  <button
                                    type="button"
                                    disabled={disconnectingProvider() === card.provider}
                                    onClick={() =>
                                      void handleDisconnectIntegration(card.provider)
                                    }
                                    class="button-link button-link-danger shrink-0 text-ui-sm"
                                  >
                                    {disconnectingProvider() === card.provider
                                      ? t("Disconnecting…")
                                      : t("Disconnect")}
                                  </button>
                                </Show>
                              </div>

                              <Show when={connected() && card.connection?.aiModelsPath}>
                                <div class="mt-3 flex items-center justify-between gap-3 rounded-control bg-surface-sunken/60 px-3 py-2 text-ink-muted text-ui-sm">
                                  <span>{t("Model for agent chats")}</span>
                                  <FilterSelect
                                    ariaLabel={t("Model for agent chats")}
                                    class="w-56 max-w-[55%] bg-surface py-1"
                                    value={card.connection?.aiModel ?? ""}
                                    disabled={updatingModelProvider() === card.provider}
                                    options={aiModelOptions(card.provider)}
                                    onChange={(model) =>
                                      void handleSelectAIModel(
                                        card.provider,
                                        model || null,
                                      )
                                    }
                                  />
                                </div>
                              </Show>
                              <Show
                                when={
                                  connected() &&
                                  card.connection?.manageUrl &&
                                  /^https?:\/\//i.test(card.connection.manageUrl)
                                }
                              >
                                <a
                                  href={card.connection?.manageUrl ?? undefined}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="button-link mt-2 text-ui-sm"
                                >
                                  {t("Manage usage")}
                                </a>
                              </Show>
                              <Show
                                when={!connected() && pastingProvider() === card.provider}
                              >
                                <form
                                  class="mt-3 space-y-2.5 rounded-card border border-line bg-surface-sunken/50 p-3"
                                  onSubmit={(event) => {
                                    event.preventDefault();
                                    handleFinishPastedConnect(card.provider);
                                  }}
                                >
                                  <div>
                                    <label
                                      class="form-label"
                                      for={`paste-${card.provider}`}
                                    >
                                      {t(
                                        "Paste the address you landed on after signing in",
                                      )}
                                    </label>
                                    <input
                                      id={`paste-${card.provider}`}
                                      type="url"
                                      required
                                      value={pastedAddress()}
                                      onInput={(event) =>
                                        setPastedAddress(event.currentTarget.value)
                                      }
                                      class="form-control bg-surface py-1.5 text-ui"
                                    />
                                  </div>
                                  <div class="flex justify-end">
                                    <Button
                                      type="submit"
                                      size="small"
                                      text={t("Finish connecting")}
                                    />
                                  </div>
                                </form>
                              </Show>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </Show>
              </Show>
            </section>
          ),
        } satisfies Record<PreferencesSection, () => JSX.Element>
      )[props.section]()}
    </div>
  );
}
