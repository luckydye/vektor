/**
 * The upload index: which document each stored file belongs to.
 *
 * An attachment is not a resource of its own — it is part of the document it
 * was uploaded to, and that document decides who may read it.
 */

import { type AclViewer, ResourceType } from "#acl/permissions.ts";
import { filterReadableResources } from "#acl/store.ts";
import { invoke } from "#core/client.ts";
import { isActiveSpace } from "#db/auth/spaceIndex.ts";
import type { SpaceStore } from "#db/client/store.ts";
import { uploadKeyFromUrl } from "#files/uploads.ts";
import type { Platform } from "#platform/platform.ts";

/**
 * What the index knows about a stored file, beyond the bytes on disk.
 *
 * A key alone says nothing a person recognises: it is a content hash. The name
 * the file was uploaded under, and the document it belongs to, live only here.
 */
export interface FileIndexEntry {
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

/**
 * What the index holds for one upload. A key with no index row and an unknown
 * space both answer `null` — the first because only a space-wide role reaches
 * such a file, the second because this runs ahead of the route's guard, which
 * is what owes that caller its refusal. Hence the `spaceId` rather than a
 * store: there may not be a database to open.
 */
export async function getFileIndexEntry(
  platform: Platform,
  spaceId: string,
  path: string,
): Promise<FileIndexEntry | null> {
  if (!(await isActiveSpace(platform, spaceId))) return null;

  const row = await invoke<FileIndexEntry | null>(spaceId, "files.get", { path });
  return row ? toFileIndexEntry(row) : null;
}

/**
 * Index entries for many keys at once. Keys the index does not know are absent
 * from the map rather than present and empty, so a caller can tell "no row" from
 * "a row that records nothing".
 */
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

/** What an upload records about the bytes it stored under `path`. */
export interface FileIndexWrite {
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

/**
 * Record an upload in the index. Keys are content hashes, so the same bytes
 * uploaded again land on an existing row: everything is refreshed except the
 * document, which the first claim keeps (see the `COALESCE`).
 */
export async function upsertFileIndexEntry(
  store: SpaceStore,
  entry: FileIndexWrite,
): Promise<void> {
  await invoke(store.spaceId, "files.set", { ...entry });
}

/** Drop the index row for `path`. The bytes and transform variants are the caller's. */
export async function deleteFileIndexEntry(
  store: SpaceStore,
  path: string,
): Promise<void> {
  await invoke(store.spaceId, "files.delete", { path });
}

/**
 * Keep only the files `viewer` may read, each authorized through the document
 * it is attached to. A `null` viewer is a trusted system caller.
 */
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
      ? // A file attached to no document is a space-wide upload, readable by
        // anyone in the space but not reachable through any one grant.
        !viewer.documentScope
      : readableParentIds.has(file.documentId),
  );
}

/**
 * An uploaded image's stored pixel dimensions, or null when they are unknown.
 *
 * Read from the `file` row rather than from the image: the columns are written
 * once at upload, and `syncFileIndex` fills them for rows that predate them. A
 * row that is still missing them — a non-image, or one not yet reconciled —
 * answers null, and the caller renders without an intrinsic ratio exactly as it
 * did before the file was indexed.
 *
 * Takes a `spaceId` rather than a store for the same reason as
 * {@link getFileIndexEntry}: callers reach this before any database is open.
 */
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

/** Width/height ratio of an uploaded image, or null when it is not known. */
export async function getUploadImageAspectRatio(
  platform: Platform,
  spaceId: string,
  url: string | string[] | undefined,
): Promise<number | null> {
  const dimensions = await getUploadImageDimensions(platform, spaceId, url);
  if (!dimensions || dimensions.height <= 0) return null;
  return dimensions.width / dimensions.height;
}
