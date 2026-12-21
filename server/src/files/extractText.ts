import { xlsxToText } from "#utils/xlsx.ts";
import { unzipSync } from "#utils/zip.ts";
import type { PdfReader } from "#files/pdf.ts";

const TEXT_MIME_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/xml",
  "text/xml",
]);

const TEXT_EXTENSIONS = new Set(["txt", "md", "csv", "json", "xml"]);

function extension(filename: string): string {
  return filename.split(".").pop()?.toLowerCase() ?? "";
}

function stripXmlTags(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractDocxText(buffer: Buffer): string {
  try {
    const files = unzipSync(new Uint8Array(buffer));
    const xmlBytes = files["word/document.xml"];
    if (!xmlBytes) return "";
    const xml = new TextDecoder().decode(xmlBytes);
    const withBreaks = xml.replace(/<w:p[ >]/g, "\n<w:p ").replace(/<w:p\/>/g, "\n");
    return stripXmlTags(withBreaks);
  } catch {
    return "";
  }
}

function extractXlsxText(buffer: Buffer): string {
  try {
    return xlsxToText(new Uint8Array(buffer));
  } catch {
    return "";
  }
}

function extractPptxText(buffer: Buffer): string {
  try {
    const files = unzipSync(new Uint8Array(buffer));
    const slideTexts: string[] = [];
    for (const [path, bytes] of Object.entries(files)) {
      if (/^ppt\/slides\/slide\d+\.xml$/.test(path)) {
        slideTexts.push(stripXmlTags(new TextDecoder().decode(bytes)));
      }
    }
    return slideTexts.join("\n");
  } catch {
    return "";
  }
}

/**
 * Best-effort text extraction for an uploaded file. PDFs go through the native
 * pdf addon (text-layer markdown; empty for scanned documents), everything
 * else through the built-in extractors. Never throws.
 */
export async function extractFileText(
  pdf: PdfReader,
  buffer: Buffer,
  originalName: string,
  mimeType: string | undefined,
): Promise<string | null> {
  const ext = extension(originalName);
  if (ext === "pdf" || mimeType === "application/pdf") {
    const inspection = await pdf.inspect(buffer).catch(() => null);
    if (!inspection) return null;
    return inspection.markdown;
  }
  return extractFileTextFromBuffer(buffer, originalName, mimeType);
}

export function extractFileTextFromBuffer(
  buffer: Buffer,
  originalName: string,
  mimeType: string | undefined,
): string | null {
  const ext = extension(originalName);

  if (TEXT_MIME_TYPES.has(mimeType ?? "") || TEXT_EXTENSIONS.has(ext)) {
    return new TextDecoder().decode(buffer).slice(0, 512_000);
  }

  const isDocx =
    mimeType ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    ext === "docx";
  if (isDocx) return extractDocxText(buffer).slice(0, 512_000);

  const isXlsx =
    mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
    ext === "xlsx";
  if (isXlsx) return extractXlsxText(buffer).slice(0, 512_000);

  const isPptx =
    mimeType ===
      "application/vnd.openxmlformats-officedocument.presentationml.presentation" ||
    ext === "pptx";
  if (isPptx) return extractPptxText(buffer).slice(0, 512_000);

  return null;
}
