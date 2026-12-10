import { getNativePdf, type NativePdfAddon } from "#platform/bun/native.ts";

export interface PdfInspection {
  pdfType: string;
  pageCount: number;
  needsOcr: boolean;
  /** Document markdown from the text layer; empty for scanned documents. */
  markdown: string;
}

export interface PdfPageImage {
  png: Buffer;
  width: number;
  height: number;
  pageCount: number;
}

export async function inspectPdf(bytes: Buffer): Promise<PdfInspection | null> {
  const addon: NativePdfAddon | null = await getNativePdf();
  if (!addon) return null;
  const result = addon.pdfInspect(bytes);
  return {
    pdfType: result.pdfType,
    pageCount: result.pageCount,
    needsOcr: result.needsOcr,
    markdown: result.markdown,
  };
}

/** Render one page (1-indexed) to PNG, scaled so its width stays within `maxWidth` pixels. */
export async function renderPdfPage(
  bytes: Buffer,
  page: number,
  maxWidth: number,
): Promise<PdfPageImage | null> {
  const addon: NativePdfAddon | null = await getNativePdf();
  if (!addon) return null;
  const result = addon.pdfRenderPage(bytes, page, maxWidth);
  return {
    png: result.png,
    width: result.width,
    height: result.height,
    pageCount: result.pageCount,
  };
}
