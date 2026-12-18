import { createEffect, onCleanup, onMount, Show } from "solid-js";
import type * as Y from "yjs";
import { canComment, canEdit } from "#acl/permissions.ts";
import { canvasCommentReference } from "#canvas/comments.ts";
import { useCanvasCursorColor } from "#composeables/useCanvasCursorColor.ts";
import {
  type CollaborationPresenceProfile,
  useCollaboration,
} from "#composeables/useCollaboration.ts";
import { useCosmetics } from "#composeables/useCosmetics.ts";
import { useDocument } from "#composeables/useDocument.ts";
import { useDocuments } from "#composeables/useDocuments.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { useToast } from "#composeables/useToast.ts";
import { useUploads } from "#composeables/useUploads.ts";
import { useUserProfile } from "#composeables/useUserProfile.ts";
import type {
  CanvasPresenceState,
  DocumentPresenceState,
} from "#editor/collaboration.ts";
import { getAvatarColor } from "#utils/avatarColor.ts";
import { CanvasComments } from "./CanvasComments.tsx";
import { CanvasElementEditor } from "./CanvasElementEditor.tsx";
import { CanvasToolbar } from "./CanvasToolbar.tsx";
import { CanvasToolProperties } from "./CanvasToolProperties.tsx";
import "#canvasPlatform";
import "#cosmetics/CosmeticElement.ts";
import "#editor/elements/rich-text-editor.ts";
import "#editor/elements/toolbar.ts";
import "./canvas-theme.css";
import "@vektorapp/canvas/ui/CanvasHostElement.ts";
import type { CanvasTransport } from "@vektorapp/canvas/document/canvasSync.ts";
import type { CanvasDocumentCollaboration } from "@vektorapp/canvas/document/collaboration.ts";
import type {
  CanvasCommentDraft,
  CanvasView,
} from "@vektorapp/canvas/runtime/controller.ts";
import type { CanvasPlugins } from "@vektorapp/canvas/runtime/plugins.ts";
import type { CanvasHostElement } from "@vektorapp/canvas/ui/CanvasHostElement.ts";
import { type Accessor, createMemo, createSignal } from "solid-js";

export interface CanvasChrome {
  view: Accessor<CanvasView | null>;
  frame<T>(read: () => T): Accessor<T>;
  run<T>(command: (view: CanvasView) => T): T | undefined;
  onFrame(): void;
}

export const swallowPointer = (event: PointerEvent) => event.stopPropagation();

function createCanvasChrome(host: () => CanvasHostElement | undefined): CanvasChrome {
  const [painted, setPainted] = createSignal(0, { equals: false });

  const view = createMemo(
    () => {
      painted();
      return host()?.view ?? null;
    },
    undefined,
    { equals: false },
  );

  return {
    view,
    frame<T>(read: () => T): Accessor<T> {
      return createMemo(() => {
        painted();
        return read();
      });
    },
    run(command) {
      const current = view();
      if (!current) return undefined;
      const result = command(current);
      host()?.requestFrame();
      return result;
    },
    onFrame() {
      setPainted((count) => count + 1);
    },
  };
}

interface Props {
  spaceId: string;
  documentId?: string;
  transport: CanvasTransport;
  plugins: CanvasPlugins;
  presenceProfiles?: CollaborationPresenceProfile<CanvasPresenceState>[];
  onPresence?: (states: CanvasPresenceState[]) => void;
  onCollaboration?: (ydoc: Y.Doc | null) => void;
}

export function Canvas(props: Props) {
  let host: CanvasHostElement | undefined;

  const toast = useToast();
  const { document: documentData, saveDocument } = useDocument(
    () => props.documentId,
    "canvas",
  );
  const { currentSpace, spaces } = useSpace();
  const { documents } = useDocuments();
  const currentUser = useUserProfile();
  const { appearance } = useCosmetics();
  const { cursorColorOverride } = useCanvasCursorColor();
  const { uploadFile } = useUploads();

  let commentStartToken = 0;

  async function startCanvasComment(draft: CanvasCommentDraft) {
    if (!props.documentId) return;
    const token = ++commentStartToken;
    let anchor = draft.anchor;
    if (draft.image) {
      try {
        const result = await uploadFile(
          new File([draft.image], "canvas-selection.png", { type: "image/png" }),
          {
            spaceId: props.spaceId,
            documentId: props.documentId,
            progressToast: false,
            errorToast: false,
          },
        );
        if (token !== commentStartToken) return;
        if (typeof result.key !== "string") {
          throw new Error("The selection image did not upload.");
        }
        anchor = { ...anchor, imageKey: result.key };
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "Could not attach the selection",
        );
        return;
      }
    }
    window.dispatchEvent(
      new CustomEvent("canvas-comment:create", {
        detail: { reference: canvasCommentReference(anchor) },
      }),
    );
  }

  function createCollaboration(options: {
    spaceId: string;
    documentId: string;
  }): CanvasDocumentCollaboration {
    const session = useCollaboration<DocumentPresenceState>({
      spaceId: options.spaceId,
      documentId: () => options.documentId,
    });

    const listeners = new Set<() => void>();
    const notify = () => {
      for (const listener of [...listeners]) listener();
    };
    createEffect(() => {
      void session.presenceProfiles();
      void appearance();
      notify();
    });

    return {
      ydoc: () => session.ydoc(),
      joinUntilReady: () => session.joinUntilReady(),
      setPresenceState: (state) =>
        session.setPresenceState(state as DocumentPresenceState),
      setupPresence: () => session.setupPresence(),
      updatePresence: () => session.updatePresence(),
      presenceProfiles: () => session.presenceProfiles(),
      appearance: () => appearance(),
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      dispose() {
        listeners.clear();
        session.dispose();
      },
    };
  }

  const chrome = createCanvasChrome(() => host);
  const isDark = chrome.frame(() => chrome.view()?.state.isDarkMode ?? false);

  createEffect(() => {
    if (!host) return;

    host.spaceid = props.spaceId;
    host.documentid = props.documentId;
    host.plugins = props.plugins;
    host.transport = props.transport;
    host.presence = props.presenceProfiles ?? [];
    host.currentuserid = currentUser()?.id;
    host.cursorcolor = cursorColorOverride() ?? getAvatarColor(currentUser()?.id);
    host.cursorcompanion = appearance().cursorCompanion ?? null;
    host.canedit = canEdit(currentSpace()?.userRole);
    host.cancomment = canComment(currentSpace()?.userRole);
    host.gridtype = documentData()?.properties?.gridtype as string | undefined;
    host.documents = () => documents();
    host.spaces = () => spaces();
    host.uploadfile = (file, target) => uploadFile(file, target);
    host.createcollaboration = createCollaboration;
    host.save = (snapshot) => saveDocument(snapshot as string, { format: "serialized" });
    host.error = (message) => toast.error(message);
    host.onpresence = (states) => props.onPresence?.(states);
    host.oncollaboration = (ydoc) => props.onCollaboration?.(ydoc);
    host.oncomment = (draft) => void startCanvasComment(draft);
    host.onframe = chrome.onFrame;
    host.changed();
  });

  onMount(() => host?.changed());
  onCleanup(() => {
    commentStartToken += 1;
    host?.destroy();
  });

  return (
    <div classList={{ "canvas-root": true, "is-dark": isDark() }}>
      <CanvasToolProperties chrome={chrome} />
      <CanvasToolbar chrome={chrome} />
      <vektor-canvas ref={host as never} />
      <Show when={props.documentId}>
        {(documentId) => (
          <CanvasComments
            spaceId={props.spaceId}
            documentId={documentId()}
            chrome={chrome}
          />
        )}
      </Show>
      <CanvasElementEditor chrome={chrome} />
    </div>
  );
}
