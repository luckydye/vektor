import type { PdfReader } from "#files/pdf.ts";
import { getNativePdf } from "./native.ts";

export const nativePdfReader: PdfReader = {
  async inspect(bytes) {
    const addon = await getNativePdf();
    if (!addon) return null;
    const result = addon.pdfInspect(bytes);
    return {
      pdfType: result.pdfType,
      pageCount: result.pageCount,
      needsOcr: result.needsOcr,
      markdown: result.markdown,
    };
  },

  async renderPage(bytes, page, maxWidth) {
    const addon = await getNativePdf();
    if (!addon) return null;
    const result = addon.pdfRenderPage(bytes, page, maxWidth);
    return {
      png: result.png,
      width: result.width,
      height: result.height,
      pageCount: result.pageCount,
    };
  },
};
