import { createMemo, Show } from "solid-js";
import { canEdit } from "#acl/permissions.ts";
import type { ChatDocumentRef } from "#api/client.ts";
import { DockedPanel } from "#components/DockedPanel.tsx";
import { DocumentBody } from "#components/DocumentBody.tsx";
import { DocumentProperties } from "#components/DocumentProperties.tsx";
import { TitleEditor } from "#components/TitleEditor.tsx";
import { useDocument } from "#composeables/useDocument.ts";
import { useExtensions } from "#composeables/useExtensions.ts";
import { useSpace } from "#composeables/useSpace.ts";
import { optionalPropertyValueToText } from "#documents/properties.ts";

export const DOCUMENT_PANEL = "bot-document";
export const DOCUMENT_PANEL_DEFAULTS = { side: "left", width: 520 } as const;

/** Document types whose views fill the panel instead of scrolling inside it. */
const fullHeightTypes = new Set(["canvas", "database", "workflow", "repository"]);

/** Document types that show the page title and property chips above the body. */
const textDocumentTypes = new Set(["document", "record"]);

interface Props {
  reference: ChatDocumentRef;
  spaceId: string;
}

/** A document the bot wrote or updated, rendered in its own docked panel. */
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

  return (
    <DockedPanel
      id={DOCUMENT_PANEL}
      title={title()}
      defaultSide={DOCUMENT_PANEL_DEFAULTS.side}
      defaultWidth={DOCUMENT_PANEL_DEFAULTS.width}
      headerStart={
        type() === "database" ? (
          <div id="document-toolbar-slot" class="flex min-w-0 items-center" />
        ) : undefined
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
              "h-full min-h-0 overflow-y-auto": !fullHeight(),
            }}
          >
            <Show when={textDocumentTypes.has(type())}>
              <div class="shrink-0 px-4 pt-4 pb-6">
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
                    readonly={readonly()}
                    initialProperties={doc().properties}
                  />
                </div>
              </div>
            </Show>

            <div classList={{ "flex min-h-0 flex-1 flex-col": fullHeight() }}>
              <DocumentBody
                content={doc().content ?? ""}
                documentId={doc().id}
                documentSlug={doc().slug}
                documentType={doc().type ?? "document"}
                extensions={extensions()}
                extensionsLoading={extensionsLoading()}
                properties={doc().properties ?? {}}
                readonly={readonly()}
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
