import { parseVektorDocumentAddress } from "#documents/address.ts";

const DOCUMENT_LINK_MIME = "application/x-vektor-document-link";

customElements.define(
  "category-target",
  class extends HTMLElement {
    dragCounter = 0;

    private readonly onDragEnter = this.handleDragEnter.bind(this);
    private readonly onDragLeave = this.handleDragLeave.bind(this);
    private readonly onDragOver = this.handleDragOver.bind(this);
    private readonly onDrop = this.handleDrop.bind(this);

    connectedCallback() {
      this.addEventListener("dragenter", this.onDragEnter);
      this.addEventListener("dragleave", this.onDragLeave);
      this.addEventListener("dragover", this.onDragOver);
      this.addEventListener("drop", this.onDrop);
    }

    disconnectedCallback() {
      this.removeEventListener("dragenter", this.onDragEnter);
      this.removeEventListener("dragleave", this.onDragLeave);
      this.removeEventListener("dragover", this.onDragOver);
      this.removeEventListener("drop", this.onDrop);
    }

    handleDragEnter(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.dragCounter++;
      this.setAttribute("data-drag-over", "true");
    }

    handleDragLeave(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.dragCounter--;

      if (this.dragCounter === 0) {
        this.removeAttribute("data-drag-over");
      }
    }

    handleDragOver(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      if (!e.dataTransfer) return;
      e.dataTransfer.dropEffect = "move";
    }

    handleDrop(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.removeAttribute("data-drag-over");
      this.dragCounter = 0;

      if (!e.dataTransfer) return;

      const structured = e.dataTransfer.getData(DOCUMENT_LINK_MIME);
      let address: unknown = null;
      try {
        address = structured.trim()
          ? (JSON.parse(structured) as { address?: unknown }).address
          : null;
      } catch {
        return;
      }

      const parsedAddress =
        typeof address === "string" ? parseVektorDocumentAddress(address) : null;
      const draggedDocumentId = parsedAddress?.documentId;
      const targetCategoryId = this.getAttribute("data-category-id");
      const targetSpaceId = this.getAttribute("data-space-id");

      if (!draggedDocumentId || !targetCategoryId || !parsedAddress) {
        throw new Error("Missing document or category ID");
      }
      if (
        parsedAddress.origin !== window.location.origin ||
        (targetSpaceId && parsedAddress.spaceId !== targetSpaceId)
      ) {
        return;
      }

      this.dispatchEvent(
        new CustomEvent("document-category-change", {
          bubbles: true,
          composed: true,
          detail: {
            documentId: draggedDocumentId,
            newCategoryId: targetCategoryId,
          },
        }),
      );
    }
  },
);
