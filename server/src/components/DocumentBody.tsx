import { type Component, createMemo } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { ExtensionInfo } from "#api/client.ts";
import { CanvasView } from "#components/CanvasView.tsx";
import {
  DatabaseDocumentView,
  type DatabaseExtensionView,
} from "#components/DatabaseDocumentView.tsx";
import { DocumentContent } from "#components/DocumentContent.tsx";
import { RepositoryView } from "#components/RepositoryView.tsx";
import { WorkflowView } from "#components/WorkflowView.tsx";
import {
  type DocumentProperties,
  optionalPropertyValueToText,
} from "#documents/properties.ts";

interface Props {
  content: string;
  documentId: string;
  /** Names the repository in its clone URL. */
  documentSlug: string;
  documentType: string;
  extensions: ExtensionInfo[];
  /**
   * Whether the extension list is still on its way. A database's configured
   * view is persisted per browser and applied once `extensions` names it, so
   * the table must not mount before then: it would read the first page of rows
   * the extension view never shows.
   */
  extensionsLoading: boolean;
  properties: DocumentProperties;
  readonly: boolean;
  spaceId: string;
  /** Fills its container instead of the viewport, for a docked panel. */
  fill?: boolean;
}

const RichTextDocumentView: Component<Props> = (props) => (
  <DocumentContent
    spaceId={props.spaceId}
    documentId={props.documentId}
    initialHtml={props.content}
    documentType={props.documentType}
    readonly={props.readonly}
  />
);

const DatabaseView: Component<Props> = (props) => {
  const views = createMemo<DatabaseExtensionView[], undefined>(
    () =>
      props.extensions.flatMap((extension) =>
        (extension.routes || [])
          .filter((route) => route.placements?.includes("database"))
          .map((route) => ({
            extensionId: extension.id,
            extensionName: extension.name,
            route,
          })),
      ),
    undefined,
    {
      equals: (a, b) =>
        a.length === b.length &&
        a.every(
          (view, index) =>
            view.extensionId === b[index]?.extensionId &&
            view.extensionName === b[index]?.extensionName &&
            view.route.path === b[index]?.route.path &&
            view.route.title === b[index]?.route.title,
        ),
    },
  );

  return (
    <DatabaseDocumentView
      databaseDocumentId={props.documentId}
      spaceId={props.spaceId}
      views={views()}
      extensionsLoading={props.extensionsLoading}
      viewConfig={props.properties._databaseViews}
      title={optionalPropertyValueToText(props.properties.title) ?? undefined}
      schemaJson={optionalPropertyValueToText(props.properties._schema) ?? undefined}
    />
  );
};

const documentViews: Readonly<Record<string, Component<Props>>> = {
  canvas: (props) => (
    <CanvasView documentId={props.documentId} spaceId={props.spaceId} fill={props.fill} />
  ),
  database: DatabaseView,
  repository: (props) => (
    // A docked panel fills its container; a repository there is the page it
    // serves, not the browser around it.
    <RepositoryView
      documentId={props.documentId}
      documentSlug={props.documentSlug}
      spaceId={props.spaceId}
      previewOnly={props.fill}
    />
  ),
  workflow: (props) => (
    <WorkflowView
      documentId={props.documentId}
      spaceId={props.spaceId}
      extensions={props.extensions}
    />
  ),
};

export function DocumentBody(props: Props) {
  const view = createMemo(
    () => documentViews[props.documentType] ?? RichTextDocumentView,
  );

  return <Dynamic component={view()} {...props} />;
}
