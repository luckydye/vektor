import { createSignal } from "solid-js";
import { DOCUMENT_PANEL_DEFAULTS } from "#components/DocumentPanel.tsx";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { parseVektorDocumentAddress } from "#documents/address.ts";

export const DOCUMENT_LINK_MIME = "application/x-vektor-document-link";

export type PanelSide = "left" | "right";

export interface DocumentPanelEntry {
  id: string;
  documentId: string;
  side: PanelSide;
}

const [panels, setPanels] = createSignal<DocumentPanelEntry[]>([]);

function panelWindowId(documentId: string): string {
  return `document-panel:${documentId}`;
}

export function parseDraggedDocument(
  dataTransfer: DataTransfer | null,
  expectedSpaceId: string | null | undefined,
): string | null {
  if (!dataTransfer) return null;
  const structured = dataTransfer.getData(DOCUMENT_LINK_MIME);
  if (!structured || !structured.trim()) return null;

  let address: unknown = null;
  try {
    address = (JSON.parse(structured) as { address?: unknown }).address ?? null;
  } catch {
    return null;
  }

  const parsed =
    typeof address === "string" ? parseVektorDocumentAddress(address) : null;
  if (!parsed?.documentId) return null;
  if (parsed.origin !== window.location.origin) return null;
  if (expectedSpaceId && parsed.spaceId !== expectedSpaceId) return null;
  return parsed.documentId;
}

export function openDocumentPanel(documentId: string, side: PanelSide): void {
  const id = panelWindowId(documentId);
  setPanels((current) => {
    const existing = current.find((entry) => entry.documentId === documentId);
    if (existing) {
      return current.map((entry) =>
        entry.documentId === documentId ? { ...entry, side } : entry,
      );
    }
    return [...current, { id, documentId, side }];
  });

  const { open, dock } = useDockedWindows();
  open(id, { mode: "docked", side, width: DOCUMENT_PANEL_DEFAULTS.width });
  dock(id, side);
}

export function closeDocumentPanel(documentId: string): void {
  setPanels((current) =>
    current.filter((entry) => entry.documentId !== documentId),
  );
}

export function useDocumentPanels() {
  return {
    panels,
    openPanel: openDocumentPanel,
    closePanel: closeDocumentPanel,
  };
}
