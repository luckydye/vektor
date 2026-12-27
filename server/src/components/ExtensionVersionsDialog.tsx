import { For, Show } from "solid-js";
import type { ExtensionVersionInfo } from "#api/client.ts";
import { useExtensionVersions } from "#composeables/useExtensionDrafts.ts";
import { useToast } from "#composeables/useToast.ts";
import { useLocale } from "#composeables/useTranslation.ts";
import { formatDate } from "#utils/dateFormat.ts";
import { Button } from "./Button.tsx";
import { Dialog } from "./Dialog.tsx";

interface Props {
  extension: { id: string; name: string; version: string };
  onClose: () => void;
}

export function ExtensionVersionsDialog(props: Props) {
  const lang = useLocale();
  const toast = useToast();
  const history = useExtensionVersions(() => props.extension.id);

  async function restore(version: ExtensionVersionInfo) {
    try {
      await history.restore(version.id);
      toast.success(`${props.extension.name} is back on version ${version.version}`);
      props.onClose();
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Failed to restore the version",
      );
    }
  }

  return (
    <Dialog show title={`Versions of ${props.extension.name}`} onClose={props.onClose}>
      <p class="mb-3 text-ink-subtle text-ui-sm">
        Version {props.extension.version} is installed. Restoring another one keeps it
        here.
      </p>
      <Show when={history.error()}>
        <p class="form-error">{history.error()?.message}</p>
      </Show>
      <Show when={!history.isPending() && !history.error()}>
        <ul class="divide-y divide-line">
          <For
            each={history.versions()}
            fallback={
              <li class="py-4 text-ink-subtle text-ui">
                There are no earlier versions yet.
              </li>
            }
          >
            {(version) => (
              <li class="flex items-center justify-between gap-4 py-2.5">
                <div class="min-w-0">
                  <p class="font-medium text-ink text-ui">Version {version.version}</p>
                  <p class="text-ink-subtle text-ui-sm">
                    Replaced {formatDate(version.replacedAt, lang)}
                  </p>
                </div>
                <Button
                  variant="secondary"
                  text="Restore"
                  disabled={history.isRestoring()}
                  onClick={() => void restore(version)}
                />
              </li>
            )}
          </For>
        </ul>
      </Show>
    </Dialog>
  );
}
