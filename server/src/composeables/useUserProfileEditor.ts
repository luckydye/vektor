import { createSignal } from "solid-js";
import { api, type CurrentUser } from "#api/client.ts";
import { notifyAvatarUserUpdated } from "#components/AvatarElement.ts";
import { useQueryClient } from "#composeables/query.ts";
import { useToast } from "#composeables/useToast.ts";
import { useTranslation } from "#composeables/useTranslation.ts";
import { patchUserProfile } from "#composeables/useUserProfile.ts";

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const ALLOWED_AVATAR_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export function useUserProfileEditor() {
  const t = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [isSavingName, setIsSavingName] = createSignal(false);
  const [isUploadingAvatar, setIsUploadingAvatar] = createSignal(false);
  const [isRemovingAvatar, setIsRemovingAvatar] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  function syncUpdatedUser(updated: CurrentUser) {
    patchUserProfile({ name: updated.name, image: updated.image ?? null });
    notifyAvatarUserUpdated({
      id: updated.id,
      name: updated.name,
      image: updated.image ?? null,
    });
    queryClient.invalidateQueries({ queryKey: ["current_user"] });
    queryClient.invalidateQueries({ queryKey: ["space-users"] });
    queryClient.invalidateQueries({ queryKey: ["instance_users"] });
  }

  async function saveName(rawName: string): Promise<boolean> {
    const trimmed = rawName.trim();
    if (!trimmed) {
      setError(t("Display name cannot be empty"));
      return false;
    }

    setIsSavingName(true);
    setError(null);
    try {
      const updated = await api.users.updateMe({ name: trimmed });
      syncUpdatedUser(updated);
      toast.success(t("Profile updated"));
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to update profile"));
      return false;
    } finally {
      setIsSavingName(false);
    }
  }

  async function uploadAvatar(file: File): Promise<boolean> {
    if (file.type && !ALLOWED_AVATAR_TYPES.has(file.type)) {
      setError(t("Only PNG, JPEG, WebP, GIF, and AVIF images are supported"));
      return false;
    }
    if (file.size > MAX_AVATAR_BYTES) {
      setError(t("Image file must be smaller than 5 MB"));
      return false;
    }

    setIsUploadingAvatar(true);
    setError(null);
    try {
      const updated = await api.users.uploadAvatar(file);
      syncUpdatedUser(updated);
      toast.success(t("Profile image updated"));
      return true;
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("Failed to upload profile image"),
      );
      return false;
    } finally {
      setIsUploadingAvatar(false);
    }
  }

  async function removeAvatar(): Promise<boolean> {
    setIsRemovingAvatar(true);
    setError(null);
    try {
      const updated = await api.users.deleteAvatar();
      syncUpdatedUser(updated);
      toast.success(t("Profile image removed"));
      return true;
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("Failed to remove profile image"),
      );
      return false;
    } finally {
      setIsRemovingAvatar(false);
    }
  }

  function clearError() {
    setError(null);
  }

  return {
    isSavingName,
    isUploadingAvatar,
    isRemovingAvatar,
    error,
    saveName,
    uploadAvatar,
    removeAvatar,
    clearError,
  };
}
