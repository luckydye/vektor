import type { IconName } from "#components/Icon.tsx";

const documentTypeIcons: Readonly<Record<string, IconName>> = {
  canvas: "canvas",
  csv: "csv-file",
  database: "database",
  document: "document",
  file: "file",
  markdown: "markdown",
  record: "record",
  repository: "repository",
  workflow: "bolt",
};

export function documentTypeIcon(type: string | null | undefined): IconName {
  return documentTypeIcons[type ?? "document"] ?? "document";
}
