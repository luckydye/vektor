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

export interface PdfReader {
  inspect(bytes: Buffer): Promise<PdfInspection | null>;
  /** Render one page (1-indexed) to PNG, scaled so its width stays within `maxWidth` pixels. */
  renderPage(bytes: Buffer, page: number, maxWidth: number): Promise<PdfPageImage | null>;
}
