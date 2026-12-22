import type { Database } from "@vektorapp/identity";
import { invoke } from "#core/client.ts";
import { uploadKeyFromUrl } from "#core/native/addon.ts";
import { isActiveSpace } from "#db/spaceIndex.ts";

export async function getUploadImageDimensions(
  authDb: Database,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<{ width: number; height: number } | null> {
  const path = Array.isArray(url) ? url[0] : url;
  const key = uploadKeyFromUrl(spaceId, path);
  if (!key) return null;
  if (!(await isActiveSpace(authDb, spaceId))) return null;

  const dimensions = await invoke(spaceId, "files.imageDimensions", { url: path });

  if (!dimensions?.width || !dimensions.height) return null;
  return { width: dimensions.width, height: dimensions.height };
}

export async function getUploadImageAspectRatio(
  authDb: Database,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<number | null> {
  const dimensions = await getUploadImageDimensions(authDb, spaceId, url);
  if (!dimensions || dimensions.height <= 0) return null;
  return dimensions.width / dimensions.height;
}
