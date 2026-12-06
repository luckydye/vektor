import {
  createVektorDocumentAddress,
  parseVektorDocumentAddress,
} from "#documents/address.ts";
import { allowsChildDocumentType } from "#documents/types.ts";

const DOCUMENT_LINK_MIME = "application/x-vektor-document-link";

let activeDrag: { documentId: string; documentType: string | null } | null = null;

customElements.define(
  "page-target",
  class extends HTMLElement {
    dragCounter = 0;

    private readonly onDragStart = this.handleDragStart.bind(this);
    private readonly onDragEnd = this.handleDragEnd.bind(this);
    private readonly onDragEnter = this.handleDragEnter.bind(this);
    private readonly onDragLeave = this.handleDragLeave.bind(this);
    private readonly onDragOver = this.handleDragOver.bind(this);
    private readonly onDrop = this.handleDrop.bind(this);

    connectedCallback() {
      this.setAttribute("draggable", "true");

      this.addEventListener("dragstart", this.onDragStart);
      this.addEventListener("dragend", this.onDragEnd);
      this.addEventListener("dragenter", this.onDragEnter);
      this.addEventListener("dragleave", this.onDragLeave);
      this.addEventListener("dragover", this.onDragOver);
      this.addEventListener("drop", this.onDrop);
    }

    disconnectedCallback() {
      this.removeEventListener("dragstart", this.onDragStart);
      this.removeEventListener("dragend", this.onDragEnd);
      this.removeEventListener("dragenter", this.onDragEnter);
      this.removeEventListener("dragleave", this.onDragLeave);
      this.removeEventListener("dragover", this.onDragOver);
      this.removeEventListener("drop", this.onDrop);

      if (!this.hasAttribute("data-dragging")) return;
      queueMicrotask(() => {
        if (!this.isConnected) this.endDrag(window);
      });
    }

    handleDragStart(e: DragEvent) {
      const documentId = this.getAttribute("data-document-id");
      if (!documentId) {
        throw new Error("Missing data-document-id attribute");
      }
      const spaceId = this.getAttribute("data-space-id") || undefined;
      const url = this.getAttribute("data-document-url") || undefined;
      const address =
        this.getAttribute("data-document-address") ||
        (spaceId
          ? createVektorDocumentAddress({
              origin: url
                ? new URL(url, window.location.origin).origin
                : window.location.origin,
              spaceId,
              documentId,
              href: url ? new URL(url, window.location.origin).href : undefined,
            })
          : undefined);
      if (!address) {
        throw new Error("Missing document address");
      }

      if (!e.dataTransfer) return;

      const documentType = this.getAttribute("data-document-type") || null;
      activeDrag = { documentId, documentType };

      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData(
        DOCUMENT_LINK_MIME,
        JSON.stringify({
          address,
          type: documentType,
        }),
      );
      if (url) {
        e.dataTransfer.setData("text/plain", new URL(url, window.location.origin).href);
      }
      this.setAttribute("data-dragging", "true");

      this.dispatchEvent(
        new CustomEvent("document-drag-start", {
          bubbles: true,
          composed: true,
          detail: { documentId, documentType },
        }),
      );

      e.stopPropagation();
    }

    handleDragEnd(_e: DragEvent) {
      this.endDrag(this);
    }

    endDrag(target: EventTarget) {
      const documentId = this.getAttribute("data-document-id");
      activeDrag = null;
      this.removeAttribute("data-dragging");
      this.removeAttribute("data-drag-over");
      this.dragCounter = 0;

      target.dispatchEvent(
        new CustomEvent("document-drag-end", {
          bubbles: true,
          composed: true,
          detail: { documentId },
        }),
      );
    }

    acceptsActiveDrag() {
      if (!activeDrag || this.hasAttribute("data-reorderable")) return true;
      return allowsChildDocumentType(
        this.getAttribute("data-document-type"),
        activeDrag.documentType,
      );
    }

    handleDragEnter(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.dragCounter++;

      const isDraggingSelf = this.hasAttribute("data-dragging");
      if (isDraggingSelf || !this.acceptsActiveDrag()) return;

      this.setAttribute("data-drag-over", "true");
    }

    handleDragLeave(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.dragCounter--;

      if (this.dragCounter === 0) {
        this.removeAttribute("data-drag-over");
        this.removeAttribute("data-drop-placement");
      }
    }

    placementFor(e: DragEvent): "before" | "after" {
      const rect = this.getBoundingClientRect();
      return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    }

    handleDragOver(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      if (!e.dataTransfer) return;

      const isDraggingSelf = this.hasAttribute("data-dragging");
      if (isDraggingSelf || !this.acceptsActiveDrag()) {
        e.dataTransfer.dropEffect = "none";
        return;
      }

      if (this.hasAttribute("data-reorderable")) {
        this.setAttribute("data-drop-placement", this.placementFor(e));
      }

      e.dataTransfer.dropEffect = "move";
    }

    handleDrop(e: DragEvent) {
      e.preventDefault();
      e.stopPropagation();

      this.removeAttribute("data-drag-over");
      this.removeAttribute("data-drop-placement");
      this.dragCounter = 0;

      const isDraggingSelf = this.hasAttribute("data-dragging");
      if (isDraggingSelf) return;

      if (!e.dataTransfer) return;

      const structured = e.dataTransfer.getData(DOCUMENT_LINK_MIME);
      let address: unknown = null;
      let draggedType: string | null = null;
      try {
        const payload =
          typeof structured === "string" && structured.trim()
            ? (JSON.parse(structured) as { address?: unknown; type?: unknown })
            : null;
        address = payload?.address ?? null;
        draggedType = typeof payload?.type === "string" ? payload.type : null;
      } catch {
        return;
      }

      const reorderable = this.hasAttribute("data-reorderable");
      if (
        !reorderable &&
        !allowsChildDocumentType(this.getAttribute("data-document-type"), draggedType)
      ) {
        return;
      }
      const parsedAddress =
        typeof address === "string" ? parseVektorDocumentAddress(address) : null;
      const draggedDocumentId = parsedAddress?.documentId;
      const targetDocumentId = this.getAttribute("data-document-id");
      const targetSpaceId = this.getAttribute("data-space-id");

      if (!draggedDocumentId || !targetDocumentId || !parsedAddress) {
        throw new Error("Missing document IDs");
      }
      if (
        parsedAddress.origin !== window.location.origin ||
        (targetSpaceId && parsedAddress.spaceId !== targetSpaceId)
      ) {
        return;
      }

      if (draggedDocumentId === targetDocumentId) return;

      if (reorderable) {
        this.dispatchEvent(
          new CustomEvent("document-reorder", {
            bubbles: true,
            composed: true,
            detail: {
              documentId: draggedDocumentId,
              targetDocumentId,
              placement: this.placementFor(e),
            },
          }),
        );
        return;
      }

      this.dispatchEvent(
        new CustomEvent("document-parent-change", {
          bubbles: true,
          composed: true,
          detail: {
            documentId: draggedDocumentId,
            newParentId: targetDocumentId,
          },
        }),
      );
    }
  },
);
