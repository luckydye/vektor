import type { PdfReader } from "#files/pdf.ts";
import { __wbg_reset_state, initSync, inspect, renderPage } from "./wasm/pdf.js";
import pdfModule from "./wasm/pdf_bg.wasm";

/** Starts over afterwards: WebAssembly memory never shrinks, and a crash leaves it broken. */
function withReader<T>(read: () => T): T {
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
