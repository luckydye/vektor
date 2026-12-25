import { createMemo, createSignal } from "solid-js";
import { usePropertyMutations } from "./useProperties.ts";
import { useSpace } from "./useSpace.ts";
import { useUploads } from "./useUploads.ts";
import { confirmDialog } from "./useDialogs.ts";

const HEADER_IMAGE_PROPERTY = "headerImage";

const UNSUPPORTED_TYPES = ["workflow"];

export function supportsHeaderImage(documentType?: string): boolean {
  return !UNSUPPORTED_TYPES.includes(documentType ?? "");
}

export const [uploadingDocumentId, setUploadingDocumentId] = createSignal<string | null>(
  null,
);

export function useHeaderImage() {
  const { currentSpaceId } = useSpace();
  const { updateProperty } = usePropertyMutations();
  const { uploadFile } = useUploads();

  const isUploading = createMemo(() => uploadingDocumentId() !== null);
  const [dialogOpen, setDialogOpen] = createSignal(false);

  async function saveHeaderImage(documentId: string, url: string) {
    await updateProperty(documentId, HEADER_IMAGE_PROPERTY, url);
  }

  function changeHeaderImage(_documentId: string) {
    setDialogOpen(true);
  }

  async function uploadHeaderImage(documentId: string, file: File) {
    const spaceId = currentSpaceId();
    if (!spaceId || uploadingDocumentId() !== null) return;
    try {
      setUploadingDocumentId(documentId);
      const result = await uploadFile(file, {
        spaceId,
        referenceId: documentId,
      });
      const url = typeof result?.url === "string" ? result.url : "";
      if (!url) throw new Error("Upload did not return a URL");
      await saveHeaderImage(documentId, url);
    } catch (error) {
      console.error("Failed to set header image:", error);
    } finally {
      setUploadingDocumentId(null);
    }
  }

  async function removeHeaderImage(documentId: string) {
    const spaceId = currentSpaceId();
    if (!spaceId) return;
    if (
      !(await confirmDialog("Remove the header image from this document?", {
        tone: "danger",
      }))
    )
      return;
    await saveHeaderImage(documentId, "");
  }

  return {
    isUploading,
    dialogOpen,
    supportsHeaderImage,
    changeHeaderImage,
    uploadHeaderImage,
    removeHeaderImage,
  };
}
