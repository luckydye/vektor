import type { PdfReader } from "#files/pdf.ts";
import { __wbg_reset_state, initSync, inspect, renderPage } from "./wasm/pdf.js";

/**
 * Loads the reader only when used, to keep it out of the startup of the Worker. Starts over
 * afterwards: WebAssembly memory never shrinks, and a crash leaves it broken.
 */
async function withReader<T>(read: () => T): Promise<T> {
  const { default: pdfModule } = await import("./wasm/pdf_bg.wasm");
  initSync({ module: pdfModule });
  try {
    return read();
  } finally {
    __wbg_reset_state();
  }
}

export const wasmPdfReader: PdfReader = {
  inspect: async (bytes) =>
    withReader(() => {
      const { pdfType, pageCount, needsOcr, markdown } = inspect(bytes);
      return { pdfType, pageCount, needsOcr, markdown };
    }),

  renderPage: async (bytes, page, maxWidth) =>
    withReader(() => {
      const { png, width, height, pageCount } = renderPage(bytes, page, maxWidth);
      return { png: Buffer.from(png), width, height, pageCount };
    }),
};
