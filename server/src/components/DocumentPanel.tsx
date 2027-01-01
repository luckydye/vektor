import { createMemo, createSignal, Show } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import type { ChatDocumentRef } from "#api/client.ts";
import { DockedPanel } from "#components/DockedPanel.tsx";
import { DocumentBody } from "#components/DocumentBody.tsx";
import { DocumentProperties } from "#components/DocumentProperties.tsx";
import { Icon } from "#components/Icon.tsx";
import { TitleEditor } from "#components/TitleEditor.tsx";
import { useDockedWindows } from "#composeables/useDockedWindows.ts";
import { useDocument } from "#composeables/useDocument.ts";
import { useExtensions } from "#composeables/useExtensions.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { optionalPropertyValueToText } from "#documents/properties.ts";
import { spacePath } from "#utils/spaceAddress.ts";

export const DOCUMENT_PANEL = "bot-document";
export const DOCUMENT_PANEL_DEFAULTS = { side: "left", width: 520 } as const;
export const EXTENSION_DOCUMENT_PANEL = "extension-document";
export const EXTENSION_DOCUMENT_PANEL_DEFAULTS = { side: "right", width: 520 } as const;

const [extensionDocument, setExtensionDocument] = createSignal<ChatDocumentRef | null>(
  null,
);

export function useExtensionDocument(): () => ChatDocumentRef | null {
  return extensionDocument;
}

export function openExtensionDocument(documentId: string): void {
  setExtensionDocument({ id: documentId });
  useDockedWindows().open(EXTENSION_DOCUMENT_PANEL, EXTENSION_DOCUMENT_PANEL_DEFAULTS);
}

export function closeExtensionDocument(): void {
  useDockedWindows().close(EXTENSION_DOCUMENT_PANEL);
}

const fullHeightTypes = new Set(["canvas", "database", "workflow", "repository"]);

const textDocumentTypes = new Set(["document", "record"]);

interface Props {
  reference: ChatDocumentRef;
  spaceId: string;
  id?: string;
  defaultSide?: "left" | "right";
  defaultWidth?: number;
  onClose?: () => void;
}

export function DocumentPanel(props: Props) {
  const { currentSpace } = useSpace();
  const { document, isLoading } = useDocument(() => props.reference.id);
  const { extensions, isLoading: extensionsLoading } = useExtensions();

  const type = createMemo(() => document()?.type ?? "document");
  const fullHeight = createMemo(() => fullHeightTypes.has(type()));
  const title = createMemo(
    () =>
      optionalPropertyValueToText(document()?.properties?.title) ??
      props.reference.title ??
      "Document",
  );
  const readonly = createMemo(
    () => !!(document()?.readonly || document()?.archived) || fullHeight(),
  );
  const editorCanEdit = createMemo(
    () => !readonly() && canEdit(currentSpace()?.userRole),
  );

  const fullPageHref = createMemo(() => {
    const space = currentSpace();
    const doc = document();
    if (!space?.slug || !doc) return undefined;
    return spacePath(space.slug, `/doc/${doc.slug || doc.id}`);
  });

  return (
    <DockedPanel
      id={props.id ?? DOCUMENT_PANEL}
      title={title()}
      defaultSide={props.defaultSide ?? DOCUMENT_PANEL_DEFAULTS.side}
      defaultWidth={props.defaultWidth ?? DOCUMENT_PANEL_DEFAULTS.width}
      onClose={props.onClose}
      headerStart={
        type() === "database" ? (
          <div id="document-toolbar-slot" class="flex min-w-0 items-center" />
        ) : undefined
      }
      actions={
        <Show when={fullPageHref()}>
          {(href) => (
            <a
              href={href()}
              title="Open full page"
              aria-label="Open full page"
              class="flex h-6 w-6 items-center justify-center rounded-control text-ink-subtle transition-colors hover:bg-surface-hover hover:text-ink"
            >
              <Icon name="link" class="h-3.5 w-3.5" />
            </a>
          )}
        </Show>
      }
    >
      <Show
        when={document()}
        fallback={
          <div class="flex h-full items-center justify-center px-4 text-center text-neutral-500 text-size-small">
            {isLoading() ? "Loading…" : "Document not found."}
          </div>
        }
      >
        {(doc) => (
          <div
            classList={{
              "flex h-full min-h-0 flex-col": fullHeight(),
              "h-full min-h-0 overflow-y-auto overflow-x-hidden": !fullHeight(),
            }}
          >
            <Show when={textDocumentTypes.has(type())}>
              <div class="shrink-0 pt-4 pr-5 pb-4 pl-9">
                <TitleEditor
                  title={title()}
                  spaceId={props.spaceId}
                  documentId={doc().id}
                  canEdit={editorCanEdit()}
                />
                <div class="mt-2">
                  <DocumentProperties
                    documentId={doc().id}
                    documentType={doc().type ?? "document"}
                    readonly={!editorCanEdit()}
                    initialProperties={doc().properties}
                  />
                </div>
              </div>
            </Show>

            <div
              class="min-w-0"
              classList={{
                "flex min-h-0 flex-1 flex-col": fullHeight(),
                "pr-2 pl-6": textDocumentTypes.has(type()),
              }}
            >
              <DocumentBody
                content={doc().content ?? ""}
                documentId={doc().id}
                documentSlug={doc().slug}
                documentType={doc().type ?? "document"}
                extensions={extensions()}
                extensionsLoading={extensionsLoading()}
                properties={doc().properties ?? {}}
                readonly={!editorCanEdit()}
                spaceId={props.spaceId}
                fill
              />
            </div>
          </div>
        )}
      </Show>
    </DockedPanel>
  );
}
