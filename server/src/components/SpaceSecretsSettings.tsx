import { createEffect, createSignal, For, on, onMount, Show } from "solid-js";
import { api, type SpaceSecret } from "#api/client.ts";
import { confirmDialog, promptDialog } from "#composeables/useDialogs.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { formatAbsoluteDate } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { SettingsSection } from "./SettingsSection.tsx";

export function SpaceSecretsSettings() {
  const lang = useLocale();
  const { currentSpace, currentSpaceId } = useSpace();

  const [secrets, setSecrets] = createSignal<SpaceSecret[]>([]);
  const [isLoadingSecrets, setIsLoadingSecrets] = createSignal(false);
  const [secretsError, setSecretsError] = createSignal<string | null>(null);
  const [isCreatingSecret, setIsCreatingSecret] = createSignal(false);
  const [isSubmittingSecret, setIsSubmittingSecret] = createSignal(false);
  const [newSecretName, setNewSecretName] = createSignal("");
  const [newSecretDescription, setNewSecretDescription] = createSignal("");
  const [newSecretValue, setNewSecretValue] = createSignal("");
  const [selectedSecretName, setSelectedSecretName] = createSignal<string | null>(null);
  const [selectedSecretValue, setSelectedSecretValue] = createSignal<string | null>(null);
  const [isLoadingSecretValue, setIsLoadingSecretValue] = createSignal(false);

  async function loadSecrets() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setIsLoadingSecrets(true);
    setSecretsError(null);

    try {
      const response = await api.secrets.get(spaceId);
      setSecrets(response.secrets || []);
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : "Failed to load secrets");
      setSecrets([]);
    } finally {
      setIsLoadingSecrets(false);
    }
  }

  function handleCancelCreateSecret() {
    setIsCreatingSecret(false);
    setNewSecretName("");
    setNewSecretDescription("");
    setNewSecretValue("");
  }

  async function handleCreateSecret() {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setIsSubmittingSecret(true);
    setSecretsError(null);

    try {
      await api.secrets.create(spaceId, {
        name: newSecretName().trim(),
        value: newSecretValue(),
        description: newSecretDescription().trim() || null,
      });
      handleCancelCreateSecret();
      await loadSecrets();
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : "Failed to save secret");
    } finally {
      setIsSubmittingSecret(false);
    }
  }

  async function handleRevealSecret(name: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    setSelectedSecretName(name);
    setSelectedSecretValue(null);
    setIsLoadingSecretValue(true);
    setSecretsError(null);

    try {
      const secret = await api.secrets.getByName(spaceId, name);
      setSelectedSecretValue(secret.value);
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : "Failed to load secret");
    } finally {
      setIsLoadingSecretValue(false);
    }
  }

  async function handleRotateSecret(name: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    const newValue = await promptDialog(`Enter new value for ${name}`);
    if (!newValue) return;

    const meta = secrets().find((s) => s.name === name);
    try {
      await api.secrets.update(spaceId, name, {
        value: newValue,
        description: meta?.description || null,
      });
      if (selectedSecretName() === name) setSelectedSecretValue(null);
      await loadSecrets();
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : "Failed to rotate secret");
    }
  }

  async function handleDeleteSecret(name: string) {
    const spaceId = currentSpace()?.id;
    if (!spaceId) return;
    if (!(await confirmDialog(`Delete secret '${name}'?`, { tone: "danger" }))) return;

    try {
      await api.secrets.delete(spaceId, name);
      if (selectedSecretName() === name) {
        setSelectedSecretName(null);
        setSelectedSecretValue(null);
      }
      await loadSecrets();
    } catch (err) {
      setSecretsError(err instanceof Error ? err.message : "Failed to delete secret");
    }
  }

  async function handleCopySelectedSecret() {
    const value = selectedSecretValue();
    if (!value) return;
    await navigator.clipboard.writeText(value);
  }

  function reload() {
    void loadSecrets();
  }

  onMount(reload);
  createEffect(
    on(
      currentSpaceId,
      (id) => {
        if (id) reload();
      },
      { defer: true },
    ),
  );

  return (
    <SettingsSection
      id="secrets"
      title="Secrets"
      description="Values that workflows and extensions in this space can read."
      icon="lock-element"
      actions={
        <Show when={!isCreatingSecret()}>
          <button
            type="button"
            onClick={() => setIsCreatingSecret(true)}
            class="button-link text-ui-sm"
          >
            + Create Secret
          </button>
        </Show>
      }
    >
      <Show when={secretsError()}>
        <div class="form-error mb-3">{secretsError()}</div>
      </Show>

      <Show when={isCreatingSecret()}>
        <div class="mb-4 rounded-card border border-line bg-surface-sunken/50 p-4">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void handleCreateSecret();
            }}
            class="space-y-3"
          >
            <div class="grid grid-cols-1 gap-3 min-[48rem]:grid-cols-2">
              <div>
                <label for="secret-name" class="form-label">
                  Name
                </label>
                <input
                  id="secret-name"
                  value={newSecretName()}
                  onInput={(e) => setNewSecretName(e.currentTarget.value)}
                  type="text"
                  required
                  placeholder="e.g. OPENAI_API_KEY"
                  class="form-control bg-surface py-1.5 font-mono text-ui"
                />
              </div>
              <div>
                <label for="secret-description" class="form-label">
                  Description
                </label>
                <input
                  id="secret-description"
                  value={newSecretDescription()}
                  onInput={(e) => setNewSecretDescription(e.currentTarget.value)}
                  type="text"
                  placeholder="Optional description"
                  class="form-control bg-surface py-1.5 text-ui"
                />
              </div>
              <div class="min-[48rem]:col-span-2">
                <label for="secret-value" class="form-label">
                  Secret Value
                </label>
                <input
                  id="secret-value"
                  value={newSecretValue()}
                  onInput={(e) => setNewSecretValue(e.currentTarget.value)}
                  type="password"
                  required
                  placeholder="Will be encrypted at rest"
                  class="form-control bg-surface py-1.5 font-mono text-ui"
                />
              </div>
            </div>
            <div class="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleCancelCreateSecret}
                class="button-ghost"
              >
                Cancel
              </button>
              <Button
                type="submit"
                disabled={isSubmittingSecret()}
                text={isSubmittingSecret() ? "Saving..." : "Save Secret"}
              />
            </div>
          </form>
        </div>
      </Show>

      <Show when={isLoadingSecrets()}>
        <div class="py-6 text-center text-ink-subtle text-ui">Loading secrets...</div>
      </Show>
      <Show when={!isLoadingSecrets() && secrets().length === 0 && !isCreatingSecret()}>
        <div class="py-6 text-center text-ink-subtle text-ui">No secrets configured</div>
      </Show>
      <Show when={!isLoadingSecrets() && secrets().length > 0}>
        <div class="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
          <For each={secrets()}>
            {(secret) => {
              const subtitle = () =>
                [
                  secret.description,
                  secret.lastUsedAt
                    ? `Last used ${formatAbsoluteDate(secret.lastUsedAt, lang)}`
                    : null,
                  `Updated ${formatAbsoluteDate(secret.updatedAt, lang)}`,
                ]
                  .filter(Boolean)
                  .join(" · ");

              return (
                <div class="flex items-center justify-between gap-4 px-4 py-3 transition-colors hover:bg-surface-hover">
                  <div class="min-w-0 flex-1">
                    <div class="truncate font-medium font-mono text-ink text-ui">
                      {secret.name}
                    </div>
                    <p
                      class="mt-0.5 truncate text-ink-subtle text-ui-sm"
                      title={subtitle()}
                    >
                      {subtitle()}
                    </p>
                  </div>
                  <div class="flex shrink-0 items-center gap-3">
                    <button
                      type="button"
                      onClick={() => void handleRevealSecret(secret.name)}
                      class="button-link text-ui-sm"
                    >
                      Reveal
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRotateSecret(secret.name)}
                      class="button-link button-link-muted text-ui-sm"
                    >
                      Rotate
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteSecret(secret.name)}
                      class="button-link button-link-danger text-ui-sm"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              );
            }}
          </For>
        </div>
      </Show>

      <Show when={selectedSecretName()}>
        {(name) => (
          <div class="mt-4 rounded-card border border-line bg-surface-sunken/50 p-4">
            <div class="mb-2.5 flex items-center justify-between gap-3">
              <p class="font-medium text-ink text-ui">
                Secret: <span class="font-mono">{name()}</span>
              </p>
              <button
                type="button"
                onClick={() => {
                  setSelectedSecretName(null);
                  setSelectedSecretValue(null);
                }}
                class="button-link button-link-muted text-ui-sm"
              >
                Close
              </button>
            </div>
            <div class="flex items-center gap-2">
              <code class="min-w-0 flex-1 select-all break-all rounded-control border border-line bg-surface px-3 py-2 font-mono text-ink text-ui-sm">
                {selectedSecretValue() ??
                  (isLoadingSecretValue() ? "Loading..." : "Not loaded")}
              </code>
              <Button
                size="small"
                variant="secondary"
                icon="copy"
                disabled={!selectedSecretValue()}
                text="Copy"
                onClick={() => void handleCopySelectedSecret()}
              />
            </div>
          </div>
        )}
      </Show>
    </SettingsSection>
  );
}
