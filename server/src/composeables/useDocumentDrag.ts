import { createSignal, onCleanup, onMount } from "solid-js";

const [draggedDocument, setDraggedDocument] = createSignal<{
  id: string;
  type: string | null;
} | null>(null);

function handleDragStart(event: Event) {
  const detail = (event as CustomEvent).detail as {
    documentId?: string;
    documentType?: string | null;
  };
  if (!detail?.documentId) return;
  setDraggedDocument({ id: detail.documentId, type: detail.documentType ?? null });
}

function handleDragEnd() {
  setDraggedDocument(null);
}

let subscribers = 0;

export function useDocumentDrag() {
  onMount(() => {
    subscribers += 1;
    if (subscribers > 1) return;
    window.addEventListener("document-drag-start", handleDragStart);
    window.addEventListener("document-drag-end", handleDragEnd);
  });

  onCleanup(() => {
    if (typeof window === "undefined") return;
    subscribers -= 1;
    if (subscribers > 0) return;
    window.removeEventListener("document-drag-start", handleDragStart);
    window.removeEventListener("document-drag-end", handleDragEnd);
    setDraggedDocument(null);
  });

  return { draggedDocument: draggedDocument };
}
