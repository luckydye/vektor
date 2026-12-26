import { createMemo } from "solid-js";
import { api } from "#api/client.ts";
import type { FilePreviewItem } from "#components/FilePreviews.tsx";
import { useQuery } from "#composeables/query.ts";
import { isTransformableImageUrl } from "#files/transformUrl.ts";

export interface ReferenceUpload {
  key: string;
  url: string;
  size: number;
  updatedAt: string;
  referenceId?: string | null;
  originalName?: string | null;
  mimeType?: string | null;
}

export function referenceUploadsQueryKey(spaceId: string, referenceId: string) {
  return ["reference-uploads", spaceId, referenceId] as const;
}

export function isImageUploadFile(file: ReferenceUpload): boolean {
  return (
    Boolean(file.mimeType?.startsWith("image/")) || isTransformableImageUrl(file.url)
  );
}

export function toFilePreviewItem(file: ReferenceUpload): FilePreviewItem {
  return {
    id: file.key,
    title: file.originalName || file.key,
    url: file.url,
    size: file.size,
    documentUrl: file.url,
  };
}

export function useReferenceUploads(
  spaceId: () => string | undefined,
  referenceId: () => string | undefined,
  enabled?: () => boolean,
) {
  const query = useQuery<ReferenceUpload[]>({
    queryKey: () => {
      const s = spaceId();
      const r = referenceId();
      return s && r ? referenceUploadsQueryKey(s, r) : ["reference-uploads", null, null];
    },
    enabled: () => Boolean(spaceId() && referenceId() && (enabled ? enabled() : true)),
    queryFn: async () => {
      const s = spaceId();
      const r = referenceId();
      if (!s || !r) return [];
      return await api.uploads.get(s, { referenceId: r });
    },
  });

  const files = createMemo(() => query.data ?? []);
  const images = createMemo(() =>
    files().filter(isImageUploadFile).map(toFilePreviewItem),
  );

  return {
    files,
    images,
    isLoading: () => query.isLoading,
    refetch: query.refetch,
  };
}
