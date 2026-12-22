import { createEffect, createSignal, Show } from "solid-js";
import { api } from "#api/client.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import {
  isRepositoryCreationEnabled,
  isWorkflowCreationEnabled,
  spacePreferenceKeys,
} from "#utils/spacePreferences.ts";
import { Button } from "./Button.tsx";
import { DeleteSpaceDialog } from "./DeleteSpaceDialog.tsx";
import { SettingsSection } from "./SettingsSection.tsx";
import { SpaceMembers } from "./SpaceMembers.tsx";
import { SpaceAppearance } from "./SpaceAppearance.tsx";
import { SpaceLayoutSettings } from "./SpaceLayoutSettings.tsx";
import { SpaceShareLinks } from "./SpaceShareLinks.tsx";
import { SwitchToggle } from "./SwitchToggle.tsx";

interface Props {
  onSaved?: () => void;
  onSavingChange?: (saving: boolean) => void;
}

const VEKTOR_VERSION = import.meta.env.VEKTOR_VERSION;

export function SpaceGeneralSettings(props: Props) {
  const { currentSpace, updateSpace } = useSpace();
  const toast = useToast();

  const [localName, setLocalName] = createSignal("");
  const [localDescription, setLocalDescription] = createSignal("");
  const [localBrandColor, setLocalBrandColor] = createSignal("#1e293b");
  const [localLogoSvg, setLocalLogoSvg] = createSignal("");
  const [localWorkflowCreationEnabled, setLocalWorkflowCreationEnabled] =
    createSignal(false);
  const [localRepositoryCreationEnabled, setLocalRepositoryCreationEnabled] =
    createSignal(false);
  const [isSaving, setIsSaving] = createSignal(false);
  const [savingFeature, setSavingFeature] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  async function saveFeature(
    key: string,
    enabled: boolean,
    localValue: () => boolean,
    setLocalValue: (value: boolean) => void,
  ) {
    const space = currentSpace();
    if (!space || savingFeature()) return;

    const previousValue = localValue();
    setLocalValue(enabled);
    setSavingFeature(key);
    setError(null);

    try {
      await api.space.patch(space.id, { preferences: { [key]: String(enabled) } });
      toast.success("Feature settings saved");
    } catch (err) {
      setLocalValue(previousValue);
      setError(err instanceof Error ? err.message : "Failed to update feature settings");
    } finally {
      setSavingFeature(null);
    }
  }

  async function handleSave() {
    const space = currentSpace();
    if (!space) return;

    setIsSaving(true);
    setError(null);

    try {
      await updateSpace(space.id, localName().trim(), space.slug, {
        description: localDescription().trim(),
        brandColor: localBrandColor(),
        logoSvg: localLogoSvg(),
        [spacePreferenceKeys.workflowCreationEnabled]: String(
          localWorkflowCreationEnabled(),
        ),
        [spacePreferenceKeys.repositoryCreationEnabled]: String(
          localRepositoryCreationEnabled(),
        ),
      });
      toast.success("Space settings saved");
      props.onSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update space");
    } finally {
      setIsSaving(false);
    }
  }

  const [showDeleteConfirm, setShowDeleteConfirm] = createSignal(false);

  createEffect(() => {
    props.onSavingChange?.(isSaving());
  });

  createEffect(() => {
    const space = currentSpace();
    if (!space) return;
    if (!savingFeature()) {
      setLocalName(space.name);
      setLocalDescription(space.preferences?.description || "");
      setLocalBrandColor(space.preferences?.brandColor || "#1e293b");
      setLocalLogoSvg(space.preferences?.logoSvg || "");
      setLocalWorkflowCreationEnabled(isWorkflowCreationEnabled(space.preferences));
      setLocalRepositoryCreationEnabled(isRepositoryCreationEnabled(space.preferences));
    }
    setError(null);
  });

  return (
    <>
      <div>
        <SettingsSection
          id="general-profile"
          title="Space profile"
          description="Name, description, logo and accent colour."
          icon="home"
        >
          <form
            id="space-settings-profile-form"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
          >
            <div class="flex flex-col gap-4 @lg:flex-row @lg:items-start @lg:gap-3.5">
              <SpaceAppearance
                name={localName()}
                brandColor={localBrandColor()}
                logo={localLogoSvg()}
                onUpdateBrandColor={setLocalBrandColor}
                onUpdateLogo={setLocalLogoSvg}
              />
              <div class="grid min-w-0 flex-1 gap-4 @lg:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]">
                <div class="min-w-0">
                  <label for="settings-space-name" class="form-label">
                    Name
                  </label>
                  <input
                    id="settings-space-name"
                    value={localName()}
                    onInput={(e) => setLocalName(e.currentTarget.value)}
                    type="text"
                    required
                    class="form-control h-11 py-0 @lg:h-9"
                  />
                </div>
                <div class="min-w-0">
                  <label for="settings-space-description" class="form-label">
                    Description
                  </label>
                  <input
                    id="settings-space-description"
                    value={localDescription()}
                    onInput={(e) => setLocalDescription(e.currentTarget.value)}
                    type="text"
                    placeholder="e.g., Engineering / Documentation"
                    class="form-control h-11 py-0 @lg:h-9"
                  />
                </div>
              </div>
            </div>
            <Show when={error()}>
              <p class="mt-4 form-error">{error()}</p>
            </Show>
          </form>
        </SettingsSection>

        <SettingsSection
          id="layout"
          title="Layout"
          description="What the space opens with and what its sidebar shows, for everyone in it."
          icon="grid-grid"
        >
          <SpaceLayoutSettings />
        </SettingsSection>

        <SettingsSection
          id="features"
          title="Features"
          description="Choose which document types members can create."
          icon="bolt"
        >
          <div class="divide-y divide-line">
            <div class="flex items-center justify-between gap-4 py-5 first:pt-0 last:pb-0">
              <div>
                <p class="font-medium text-ink text-ui">Workflows</p>
                <p class="mt-0.5 text-ink-subtle text-ui-sm">
                  Allow members to create workflow documents in this space.
                </p>
              </div>
              <SwitchToggle
                value={localWorkflowCreationEnabled()}
                disabled={
                  savingFeature() === spacePreferenceKeys.workflowCreationEnabled
                }
                onInput={(enabled) =>
                  void saveFeature(
                    spacePreferenceKeys.workflowCreationEnabled,
                    enabled,
                    localWorkflowCreationEnabled,
                    setLocalWorkflowCreationEnabled,
                  )
                }
              />
            </div>
            <div class="flex items-center justify-between gap-4 py-5 first:pt-0 last:pb-0">
              <div>
                <p class="font-medium text-ink text-ui">Repositories</p>
                <p class="mt-0.5 text-ink-subtle text-ui-sm">
                  Allow members to create repository documents in this space.
                </p>
              </div>
              <SwitchToggle
                value={localRepositoryCreationEnabled()}
                disabled={
                  savingFeature() === spacePreferenceKeys.repositoryCreationEnabled
                }
                onInput={(enabled) =>
                  void saveFeature(
                    spacePreferenceKeys.repositoryCreationEnabled,
                    enabled,
                    localRepositoryCreationEnabled,
                    setLocalRepositoryCreationEnabled,
                  )
                }
              />
            </div>
          </div>
        </SettingsSection>

        <SettingsSection
          id="access"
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

        <SettingsSection
          id="danger-zone"
          title="Danger zone"
          description="All documents and data will be archived. This cannot be undone."
          icon="delete-entry"
        >
          <div class="flex flex-wrap items-center justify-between gap-4">
            <p class="text-ink-subtle text-ui-sm">
              Permanently removes access for everyone.
            </p>
            <Button
              variant="secondary"
              text="Delete space"
              class="border-danger-line bg-transparent text-danger-text enabled:hover:border-danger-line enabled:hover:bg-danger-soft enabled:hover:text-danger-text enabled:active:bg-danger-soft"
              onClick={() => setShowDeleteConfirm(true)}
            />
          </div>
        </SettingsSection>

        <div class="mt-12 text-right text-ink-subtle opacity-40">
          <span>Vektor v{VEKTOR_VERSION}</span>
        </div>
      </div>

      <DeleteSpaceDialog
        space={showDeleteConfirm() ? currentSpace() : null}
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={async (spaceId) => {
          await api.space.delete(spaceId);
          window.location.href = "/";
        }}
      />
    </>
  );
}
