import type * as Y from "yjs";
import type { PublicUserAppearance } from "#cosmetics/types.ts";
import type {
  DocumentPresenceProfile,
  DocumentPresenceState,
} from "#editor/collaboration.ts";

export interface CanvasDocumentCollaboration {
  ydoc(): Y.Doc;
  joinUntilReady(): Promise<void>;
  setPresenceState(state: DocumentPresenceState): void;
  setupPresence(): Promise<void> | void;
  updatePresence(): void;
  presenceProfiles(): DocumentPresenceProfile[];
  appearance(): PublicUserAppearance | undefined;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export type CanvasCollaborationFactory = (options: {
  spaceId: string;
  documentId: string;
}) => CanvasDocumentCollaboration;
