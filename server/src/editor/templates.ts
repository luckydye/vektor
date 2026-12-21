import { extensions } from "#extensions/manager.ts";

function parseBody(html: string): HTMLElement {
  return new DOMParser().parseFromString(html, "text/html").body;
}

function stripDocumentScopedMarks(html: string): string {
  const body = parseBody(html);
  for (const anchor of body.querySelectorAll("[data-comment-id]")) {
    anchor.replaceWith(...anchor.childNodes);
  }
  return body.innerHTML;
}

export function templatePreviewText(html: string, maxLength = 140): string {
  const text = parseBody(html).textContent?.replace(/\s+/g, " ").trim();
  if (!text) return "";
  return text.length > maxLength ? `${text.slice(0, maxLength).trimEnd()}…` : text;
}

const EDITOR_WAIT_FRAMES = 30;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function waitForActiveEditor() {
  for (let frame = 0; frame < EDITOR_WAIT_FRAMES; frame++) {
    const editor = extensions.getActiveEditor();
    if (editor) return editor;
    await nextFrame();
  }
  return null;
}

export async function insertTemplateContent(content: string): Promise<boolean> {
  const editor = await waitForActiveEditor();
  if (!editor) return false;

  editor.chain().focus().insertContent(stripDocumentScopedMarks(content)).run();
  return true;
}
