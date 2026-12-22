import type { TranslationKey } from "#utils/lang.ts";
import {
  isRepositoryCreationEnabled,
  isWorkflowCreationEnabled,
} from "#utils/spacePreferences.ts";
import type { IconName } from "./Icon.tsx";

export type DocumentType = "document" | "canvas" | "workflow" | "database" | "repository";

const documentOptions: Array<{
  type: DocumentType;
  title: TranslationKey;
  description: string;
  icon: IconName;
}> = [
  {
    type: "document",
    title: "Document",
    description: "Write rich text with headings, lists and collaborative editing.",
    icon: "document",
  },
  {
    type: "canvas",
    title: "Canvas",
    description: "Visualize ideas and connect things on a flexible canvas.",
    icon: "canvas",
  },
  {
    type: "workflow",
    title: "Workflow",
    description: "Map steps and automate processes with ease.",
    icon: "bolt",
  },
  {
    type: "database",
    title: "Database",
    description: "Organize and manage data in structured tables.",
    icon: "database",
  },
  {
    type: "repository",
    title: "Repository",
    description: "Host code with git, and browse it here.",
    icon: "repository",
  },
];

/** The kinds of documents people can create in a space with these preferences. */
export function availableDocumentTypes(preferences: Record<string, string> | undefined) {
  return documentOptions.filter(({ type }) => {
    if (type === "workflow") return isWorkflowCreationEnabled(preferences);
    if (type === "repository") return isRepositoryCreationEnabled(preferences);
    return true;
  });
}
