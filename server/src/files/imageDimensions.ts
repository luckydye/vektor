import { invoke } from "#core/client.ts";
import { uploadKeyFromUrl } from "#core/native/addon.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import type { Platform } from "#platform/platform.ts";

export async function getUploadImageDimensions(
  platform: Platform,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<{ width: number; height: number } | null> {
  const path = Array.isArray(url) ? url[0] : url;
  const key = uploadKeyFromUrl(spaceId, path);
  if (!key) return null;
  if (!(await isActiveSpace(platform, spaceId))) return null;

  const dimensions = await invoke(spaceId, "files.imageDimensions", { url: path });

  if (!dimensions?.width || !dimensions.height) return null;
  return { width: dimensions.width, height: dimensions.height };
}

export async function getUploadImageAspectRatio(
  platform: Platform,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<number | null> {
  const dimensions = await getUploadImageDimensions(platform, spaceId, url);
  if (!dimensions || dimensions.height <= 0) return null;
  return dimensions.width / dimensions.height;
}
