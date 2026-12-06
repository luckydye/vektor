import { slugify } from "#utils/slug.ts";

export const workflowRunDocumentType = "workflow-run";

export const repositoryDocumentType = "repository";

const serializedDocumentTypes = new Set(["canvas", "workflow"]);

export function isSerializedDocumentType(type: unknown): type is string {
  return typeof type === "string" && serializedDocumentTypes.has(type);
}

export function documentIsReadonly(document: { readonly?: boolean }): boolean {
  return Boolean(document.readonly);
}

export const allowedChildDocumentTypes: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["workflow", [workflowRunDocumentType]],
  ["database", ["record"]],
  [workflowRunDocumentType, []],
  [repositoryDocumentType, []],
]);

export function allowsChildDocumentType(
  parentType: string | null | undefined,
  childType: string | null | undefined,
): boolean {
  const allowedTypes = allowedChildDocumentTypes.get(parentType ?? "document");
  return allowedTypes === undefined || allowedTypes.includes(childType ?? "document");
}

export const commentableDocumentTypes: readonly string[] = ["document"];
export const documentEditorTypes: readonly string[] = ["document", "workflow", "record"];

export function supportsComments(type: string | null | undefined): boolean {
  return commentableDocumentTypes.includes(type ?? "document");
}

export function supportsDocumentEditor(type: string | null | undefined): boolean {
  return documentEditorTypes.includes(type ?? "document");
}

const placeholderDocumentTitles: Readonly<Record<string, string>> = {
  document: "Untitled Document",
  canvas: "Untitled Canvas",
  database: "Untitled Database",
  workflow: "Untitled Workflow",
  repository: "Untitled Repository",
  record: "Untitled Record",
};

export function placeholderDocumentTitle(type: string | null | undefined): string {
  return placeholderDocumentTitles[type ?? "document"] ?? "Untitled";
}

const placeholderSlugs = new Set(
  [...Object.values(placeholderDocumentTitles), "Untitled"].map(slugify),
);

export function fallbackDocumentSlug(uniquePart: string): string {
  return `document-${uniquePart.slice(-8)}`;
}

const fallbackSlugPattern = /^document-[0-9a-f]{8}$/;

export function isPlaceholderDocumentSlug(slug: string): boolean {
  if (fallbackSlugPattern.test(slug)) return true;
  const base = slug.replace(/-\d+$/, "");
  return placeholderSlugs.has(base) || fallbackSlugPattern.test(base);
}
