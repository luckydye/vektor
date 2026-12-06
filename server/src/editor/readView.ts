import docStyles from "#editor/css/document.css?inline";
import { sanitizeDocumentHtml } from "#utils/html.ts";

function escapeRawTextElement(value: string) {
  return value.replace(/<\/(script|style)/gi, "<\\/$1");
}

interface DocumentReadOptions {
  readonly?: boolean;
}

export function renderDocumentReadShadowHtml(
  html: string,
  options: DocumentReadOptions = {},
): string {
  return [
    '<template shadowrootmode="open">',
    `<style data-document-styles>${escapeRawTextElement(docStyles)}</style>`,
    '<div part="content"><div>',
    renderDocumentReadHtml(html, options),
    "</div></div>",
    "</template>",
  ].join("");
}

export function renderDocumentReadHtml(
  html: string,
  options: DocumentReadOptions = {},
): string {
  const sanitized = sanitizeDocumentHtml(html);
  if (!options.readonly) return sanitized;

  return sanitized.replace(
    /<input(?=[^>]*\btype="checkbox"(?:\s|>))([^>]*)>/gu,
    (input, attributes: string) =>
      /\sdisabled(?:\s|=|>)/u.test(input)
        ? input
        : `<input${attributes} data-document-readonly-disabled disabled>`,
  );
}
