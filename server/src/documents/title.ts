import type { SelectMenuItem } from "#components/SelectMenu.tsx";
import { type DocumentProperties, propertyValueToText } from "#documents/properties.ts";
import { t } from "#utils/lang.ts";
import { documentTypeIcon } from "./icons.ts";

export function documentTitle(
  document: {
    properties?: DocumentProperties | null;
  },
  lang: string,
): string {
  const title = document.properties?.title;
  return title ? propertyValueToText(title) : t("Untitled", lang);
}

export function documentOption(
  document: { id: string; type?: string | null; properties?: DocumentProperties | null },
  lang: string,
): SelectMenuItem {
  return {
    id: document.id,
    label: documentTitle(document, lang),
    icon: documentTypeIcon(document.type),
  };
}
