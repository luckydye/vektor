import { type AclViewer, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { uploadKeyFromUrl } from "#files/uploads.ts";
import type { Platform } from "#platform/platform.ts";

interface FileIndexEntry {
  documentId: string | null;
  originalName: string | null;
  mimeType: string | null;
}

function toFileIndexEntry(row: FileIndexEntry): FileIndexEntry {
  return {
    documentId: row.documentId ?? null,
    originalName: row.originalName ?? null,
    mimeType: row.mimeType ?? null,
  };
}

export async function getFileIndexEntry(
  platform: Platform,
  spaceId: string,
  path: string,
): Promise<FileIndexEntry | null> {
  if (!(await isActiveSpace(platform, spaceId))) return null;

  const row = await invoke<FileIndexEntry | null>(spaceId, "files.get", { path });
  return row ? toFileIndexEntry(row) : null;
}

export async function getFileIndexEntries(
  _platform: Platform,
  spaceId: string,
  paths: string[],
): Promise<Map<string, FileIndexEntry>> {
  const rows = await invoke<Record<string, FileIndexEntry>>(spaceId, "files.getMany", {
    paths,
  });
  return new Map(
    Object.entries(rows).map(([path, row]) => [path, toFileIndexEntry(row)]),
  );
}

interface FileIndexWrite {
  path: string;
  documentId: string | null;
  originalName: string;
  mimeType: string | null;
  size: number;
  width: number | null;
  height: number | null;
  url: string;
  extractedText: string | null;
}

export async function upsertFileIndexEntry(
  store: SpaceStore,
  entry: FileIndexWrite,
): Promise<void> {
  await invoke(store.spaceId, "files.set", { ...entry });
}

export async function filterAccessibleFiles<T extends { documentId: string | null }>(
  platform: Platform,
  spaceId: string,
  files: T[],
  viewer: AclViewer | null,
): Promise<T[]> {
  if (!viewer) return files;

  const parentIds = [
    ...new Set(
      files
        .map((file) => file.documentId)
        .filter((documentId): documentId is string => documentId !== null),
    ),
  ];
  const readableParentIds = await filterReadableResources(
    platform,
    spaceId,
    ResourceType.DOCUMENT,
    parentIds,
    viewer,
  );

  return files.filter((file) =>
    file.documentId === null
      ? !viewer.documentScope
      : readableParentIds.has(file.documentId),
  );
}

export async function getUploadImageDimensions(
  platform: Platform,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<{ width: number; height: number } | null> {
  const path = Array.isArray(url) ? url[0] : url;
  const key = uploadKeyFromUrl(spaceId, path);
  if (!key) return null;
  if (!(await isActiveSpace(platform, spaceId))) return null;

  const dimensions = await invoke<{ width: number; height: number } | null>(
    spaceId,
    "files.imageDimensions",
    { url: path },
  );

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
