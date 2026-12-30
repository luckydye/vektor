import { createEffect, createMemo, createSignal, Show } from "solid-js";
import { useTranslation } from "#composeables/useTranslation.ts";
import type { PublicUserAppearance } from "#cosmetics/types.ts";
import "./AvatarElement.ts";
import { Button } from "./Button.tsx";

export interface EditableProfileUser {
  id: string;
  name: string;
  email: string;
  image?: string | null;
  appearance?: PublicUserAppearance;
}

interface Props {
  user: EditableProfileUser | undefined;
  isSavingName: boolean;
  isUploadingAvatar: boolean;
  isRemovingAvatar: boolean;
  error: string | null;
  onSaveName: (name: string) => void | Promise<unknown>;
  onUploadAvatar: (file: File) => void | Promise<unknown>;
  onRemoveAvatar: () => void | Promise<unknown>;
  onClearError?: () => void;
}

export function UserProfileSettings(props: Props) {
  const t = useTranslation();
  const [nameInput, setNameInput] = createSignal("");

  createEffect(() => {
    setNameInput(props.user?.name ?? "");
  });

  const trimmedName = createMemo(() => nameInput().trim());
  const isNameDirty = createMemo(
    () => Boolean(props.user) && trimmedName() !== (props.user?.name ?? ""),
  );
  const isAvatarBusy = createMemo(
    () => props.isUploadingAvatar || props.isRemovingAvatar,
  );
  const hasImage = createMemo(() => Boolean(props.user?.image));

  function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    void props.onUploadAvatar(file);
  }

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (!isNameDirty() || !trimmedName() || props.isSavingName) return;
    void props.onSaveName(trimmedName());
  }

  return (
    <div class="space-y-4 py-4 first:pt-0">
      <div class="flex items-center gap-3.5">
        <vektor-avatar size="48" prop:user={props.user} />
        <div class="min-w-0 flex-1">
          <p class="font-medium text-ink text-ui">{t("Profile image")}</p>
          <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
            <label
              class="button-secondary button-small focus-within:ring-2 focus-within:ring-accent/30"
              classList={{
                "cursor-pointer": !isAvatarBusy(),
                "pointer-events-none opacity-60": isAvatarBusy(),
              }}
            >
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                disabled={isAvatarBusy()}
                class="sr-only"
                onChange={handleFileChange}
              />
              {props.isUploadingAvatar
                ? t("Uploading…")
                : hasImage()
                  ? t("Change image")
                  : t("Upload image")}
            </label>
            <Show when={hasImage()}>
              <button
                type="button"
                disabled={isAvatarBusy()}
                class="button-ghost button-small"
                onClick={() => void props.onRemoveAvatar()}
              >
                {props.isRemovingAvatar ? t("Removing…") : t("Remove")}
              </button>
            </Show>
          </div>
        </div>
      </div>

      <form class="space-y-1.5" onSubmit={handleSubmit}>
        <label for="user-profile-display-name" class="form-label">
          {t("Display name")}
        </label>
        <div class="flex items-center gap-2">
          <input
            id="user-profile-display-name"
            type="text"
            required
            maxLength={100}
            value={nameInput()}
            disabled={!props.user || props.isSavingName}
            placeholder={t("Your Name")}
            onInput={(event) => {
              setNameInput(event.currentTarget.value);
              props.onClearError?.();
            }}
            class="form-control h-9 flex-1 py-0 text-ui"
          />
          <Button
            type="submit"
            size="small"
            disabled={!isNameDirty() || !trimmedName() || props.isSavingName}
            text={props.isSavingName ? t("Saving…") : t("Save")}
          />
        </div>
      </form>

      <Show when={props.error}>
        <p class="form-error">{props.error}</p>
      </Show>
    </div>
  );
}
