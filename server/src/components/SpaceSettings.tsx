import { useLocation, useNavigate } from "@solidjs/router";
import { createMemo, createSignal, Show } from "solid-js";
import { Permission } from "#acl/permissions.ts";
import { useRunners } from "#composeables/useRunners.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { isNoAuthMode } from "#config";
import { isWorkflowCreationEnabled } from "#utils/spacePreferences.ts";
import {
  resolveSpaceSettingsHash,
  spaceSettingsTabs,
} from "#utils/spaceSettingsDestinations.ts";
import { ArchivedBots } from "./ArchivedBots.tsx";
import { ArchivedDocuments } from "./ArchivedDocuments.tsx";
import { Button } from "./Button.tsx";
import { ExtensionSettings } from "./ExtensionSettings.tsx";
import { JobsSettings } from "./JobsSettings.tsx";
import { SettingsLayout } from "./SettingsLayout.tsx";
import { SettingsSection } from "./SettingsSection.tsx";
import { SpaceAISystemPrompt } from "./SpaceAISystemPrompt.tsx";
import { SpaceGeneralSettings } from "./SpaceGeneralSettings.tsx";
import { SpaceLimits } from "./SpaceLimits.tsx";
import { SpaceLocalAgent } from "./SpaceLocalAgent.tsx";
import { SpaceLogo } from "./SpaceLogo.tsx";
import { SpaceMembers } from "./SpaceMembers.tsx";
import { SpaceRunners } from "./SpaceRunners.tsx";
import { SpaceSecretsSettings } from "./SpaceSecretsSettings.tsx";
import { SpaceShareLinks } from "./SpaceShareLinks.tsx";

export function SpaceSettings() {
  const { currentSpace } = useSpace();
  const isOwner = createMemo(() => currentSpace()?.userRole === Permission.OWNER);
  const workflowsEnabled = createMemo(() =>
    isWorkflowCreationEnabled(currentSpace()?.preferences),
  );
  const runners = useRunners(isOwner);
  const location = useLocation();
  const navigate = useNavigate();
  const target = createMemo(() => resolveSpaceSettingsHash(location.hash));
  const [savingGeneral, setSavingGeneral] = createSignal(false);
  const [dirtyGeneral, setDirtyGeneral] = createSignal(false);

  const header = () => {
    const space = currentSpace();
    if (!space) return undefined;
    const brandColor = space.preferences?.brandColor || "#42516d";
    const logoSvg = space.preferences?.logoSvg;

    return (
      <div class="flex min-w-0 items-center gap-2.5">
        <div
          class="flex h-7 w-7 flex-none items-center justify-center overflow-hidden rounded-control"
          classList={{ "bg-primary-500": !logoSvg }}
          style={logoSvg ? undefined : { "background-color": brandColor }}
        >
          <SpaceLogo
            logoSvg={logoSvg}
            class="h-full w-full object-cover"
            fallbackClass="h-4 w-4 text-white"
          />
        </div>
        <div class="flex min-w-0 items-center gap-1.5 text-ui">
          <span class="truncate font-medium text-ink">{space.name}</span>
          <span class="text-ink-subtle max-md:hidden">/</span>
          <span class="whitespace-nowrap text-ink-muted max-md:hidden">
            Space settings
          </span>
        </div>
      </div>
    );
  };

  const footer = () =>
    target().tab === "general" ? (
      <div class="flex items-center justify-end gap-3">
        <Show when={dirtyGeneral()}>
          <span class="text-ink-subtle text-ui-sm">You have unsaved changes</span>
        </Show>
        <Button
          type="submit"
          form="space-settings-profile-form"
          disabled={!dirtyGeneral() || savingGeneral()}
          text={savingGeneral() ? "Saving…" : "Save changes"}
        />
      </div>
    ) : undefined;

  return (
    <SettingsLayout
      tabs={spaceSettingsTabs()}
      activeTab={target().tab}
      activeSection={target().section}
      disabledTabs={workflowsEnabled() ? [] : ["jobs"]}
      header={header()}
      footer={footer()}
      onTabChange={(id) =>
        navigate(`${location.pathname}${location.search}#${id}`, { resolve: false })
      }
      panels={{
        general: () => (
          <SpaceGeneralSettings
            onSavingChange={setSavingGeneral}
            onDirtyChange={setDirtyGeneral}
          />
        ),
        access: () => (
          <>
            <SettingsSection
              id="members"
              title="Members & access"
              description="Members, groups and tokens with access to this space."
              icon="users"
            >
              <SpaceMembers />
            </SettingsSection>
            <SettingsSection
              id="share-links"
              title="Share links"
              description="Review every read-only link created for pages in this space."
              icon="link"
            >
              <SpaceShareLinks />
            </SettingsSection>
          </>
        ),
        integrations: () => (
          <>
            <SettingsSection
              id="extensions"
              title="Extensions"
              description="Install and manage extensions to add functionality."
              icon="extension"
            >
              <ExtensionSettings />
            </SettingsSection>
            <Show when={currentSpace()?.userRole === Permission.OWNER}>
              <SpaceSecretsSettings />
            </Show>
          </>
        ),
        limits: () => (
          <Show
            when={isOwner()}
            fallback={
              <p class="text-ink-subtle text-ui">
                Only space owners view and change limits.
              </p>
            }
          >
            <SpaceLimits />
          </Show>
        ),
        ai: () => (
          <Show
            when={isOwner()}
            fallback={
              <p class="text-ink-subtle text-ui">
                Only space owners manage AI settings and runners.
              </p>
            }
          >
            <Show when={isNoAuthMode()}>
              <SpaceLocalAgent />
            </Show>
            <SpaceAISystemPrompt />
            <SettingsSection
              id="runners"
              title="Runners"
              description="Where this space's jobs, workflows and your agents can run instead of the server."
              icon="source-code"
            >
              <SpaceRunners
                nodes={runners.nodes()}
                runners={runners.runners()}
                onAdd={runners.add}
                onDescribe={runners.describe}
                onRemove={runners.remove}
              />
            </SettingsSection>
          </Show>
        ),
        jobs: () => (
          <Show
            when={workflowsEnabled()}
            fallback={
              <p class="text-ink-subtle text-ui">
                Workflows are disabled in this space. Enable them under General.
              </p>
            }
          >
            <JobsSettings />
          </Show>
        ),
        archive: () => (
          <>
            <SettingsSection
              id="archived-documents"
              title="Archived Documents"
              description="Restore or permanently delete archived documents."
              icon="archive-document"
            >
              <Show when={currentSpace()}>
                {(space) => <ArchivedDocuments spaceId={space().id} />}
              </Show>
            </SettingsSection>
            <SettingsSection
              id="archived-bots"
              title="Archived Bots"
              description="Restore archived bots, or delete them for good."
              icon="agent-chat"
            >
              <ArchivedBots />
            </SettingsSection>
          </>
        ),
      }}
    />
  );
}
