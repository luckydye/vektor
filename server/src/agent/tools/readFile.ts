import { basename } from "node:path";
import type { ToolImage } from "@vektorapp/agent";
import { expectNumber, expectString } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { readUpload, uploadedImage } from "#agent/toolkit/uploads.ts";
import type { ToolWorkspace } from "#agent/toolkit/workspace.ts";
import { isSafeUploadPath, uploadKeyFromUrl } from "#core/native/addon.ts";
import { mimeTypeForExtension } from "#files/fileTypes.ts";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PREVIEW_CHARS = 1500;
const VIEWABLE_IMAGES: Record<string, ToolImage["mediaType"]> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

export const readFile: VektorTool = {
  name: "read_file",
  description:
    'Read an uploaded file by path — the id of a type "file" search_documents result (its fileUrl works ' +
    "too). Saves the bytes into the workspace at uploads/<path> and returns size, MIME type and a short " +
    "text preview; process the file with bash or javascript (grep, unzip, html-to-markdown, …). Images " +
    "return an image result instead. PDFs render the requested page (default 1) as an image — read it — " +
    "and extract the text layer to uploads/<path>.md for the full text; scanned PDFs have no text layer. " +
    "Without a workspace the bytes are returned as base64.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: 'Upload path or fileUrl, e.g. "44/44c9….html".',
      },
      page: {
        type: "number",
        description: "PDF page to render, 1-indexed. Defaults to 1.",
      },
    },
    required: ["path"],
  },
  async run(args, config, workspace) {
    const raw = expectString(args, "path");
    const path =
      uploadKeyFromUrl(config.spaceId, raw) ?? (isSafeUploadPath(raw) ? raw : null);
    if (!path) {
      throw new Error(
        `Invalid upload path "${raw}" — pass the id of a search_documents file result`,
      );
    }
    const extension = path.split(".").pop()?.toLowerCase() ?? "";
    const bytes = await readUpload(config, path);

    const mediaType = VIEWABLE_IMAGES[extension];
    if (mediaType) {
      if (bytes.length > MAX_IMAGE_BYTES) {
        throw new Error(
          `"${path}" is too large to view (${bytes.length} bytes, limit ${MAX_IMAGE_BYTES})`,
        );
      }
      return {
        kind: "image",
        mediaType,
        data: bytes.toString("base64"),
        key: path,
        description: `Image ${path}.`,
      } satisfies ToolImage;
    }

    const file = { path, mimeType: mimeTypeForExtension(extension), size: bytes.length };
    if (bytes.length > MAX_FILE_BYTES) {
      return { ...file, note: "File exceeds 25 MB and was not saved to the workspace." };
    }
    if (extension === "pdf") {
      const page = expectNumber(args, "page", { optional: true }) ?? 1;
      return await readPdf(config, file, bytes, page, workspace);
    }
    if (!workspace) return { ...file, base64: bytes.toString("base64") };

    const savedTo = await workspace.writeFile(`uploads/${path}`, bytes);
    const text = new TextDecoder().decode(bytes);
    const isText = !text.includes("\0") && text.trim() !== "";
    return {
      ...file,
      savedTo,
      ...(isText ? { preview: text.slice(0, PREVIEW_CHARS) } : {}),
    };
  },
};

async function readPdf(
  config: ToolConfig,
  file: { path: string; mimeType: string; size: number },
  bytes: Buffer,
  page: number,
  workspace?: ToolWorkspace,
) {
  const unavailable = "PDF reading is unavailable — the native pdf addon is not built";
  const inspection = await config.pdf.inspect(bytes);
  if (!inspection) throw new Error(unavailable);
  const { pageCount, needsOcr, markdown } = inspection;
  if (!workspace) {
    return { ...file, pageCount, needsOcr, ...(markdown ? { text: markdown } : {}) };
  }

  const savedTo = await workspace.writeFile(`uploads/${file.path}`, bytes);
  const textSavedTo = markdown
    ? await workspace.writeFile(`uploads/${file.path}.md`, Buffer.from(markdown))
    : undefined;
  const rendered = await config.pdf.renderPage(bytes, page, 1600);
  if (!rendered) throw new Error(unavailable);
  const textNote = needsOcr
    ? " Scanned document — the pages carry no text layer, read the images."
    : textSavedTo
      ? ` The extracted text layer is at ${textSavedTo}.`
      : "";
  return await uploadedImage(config, {
    filename: `${basename(file.path)}-page-${page}.png`,
    bytes: Buffer.from(rendered.png),
    description: `Page ${page} of ${pageCount} of ${file.path}.${textNote}`,
    meta: {
      ...file,
      savedTo,
      pageCount,
      needsOcr,
      ...(textSavedTo ? { textSavedTo } : {}),
    },
  });
}
