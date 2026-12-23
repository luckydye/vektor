export interface PdfPage {
  /** An RGB JPEG that covers the page. */
  image: Blob;
  pixelWidth: number;
  pixelHeight: number;
  /** Page size in points, 72 to the inch. */
  width: number;
  height: number;
}

/** Writes a PDF with one full-page image per page. */
export function imagesToPdf(pages: readonly PdfPage[]): Blob {
  if (pages.length === 0) throw new Error("A PDF needs at least one page");
  const parts: (string | Blob)[] = [];
  const offsets: number[] = [];
  let length = 0;
  const write = (part: string | Blob) => {
    parts.push(part);
    length += typeof part === "string" ? part.length : part.size;
  };
  const object = (...body: (string | Blob)[]) => {
    offsets.push(length);
    write(`${offsets.length} 0 obj\n`);
    for (const part of body) write(part);
    write("\nendobj\n");
  };
  const pageId = (index: number) => 3 + index * 3;

  write("%PDF-1.4\n");
  object("<< /Type /Catalog /Pages 2 0 R >>");
  const kids = pages.map((_page, index) => `${pageId(index)} 0 R`).join(" ");
  object(`<< /Type /Pages /Count ${pages.length} /Kids [${kids}] >>`);
  pages.forEach((page, index) => {
    const id = pageId(index);
    const width = page.width.toFixed(2);
    const height = page.height.toFixed(2);
    const content = `${width} 0 0 ${height} 0 0 cm /Image Do`;
    object(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << /XObject << /Image ${id + 2} 0 R >> >> /Contents ${id + 1} 0 R >>`,
    );
    object(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    object(
      `<< /Type /XObject /Subtype /Image /Width ${page.pixelWidth} /Height ${page.pixelHeight} ` +
        "/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode " +
        `/Length ${page.image.size} >>\nstream\n`,
      page.image,
      "\nendstream",
    );
  });
  const table = length;
  const entries = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`);
  const size = offsets.length + 1;
  write(`xref\n0 ${size}\n0000000000 65535 f \n${entries.join("")}`);
  write(
    `trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`,
  );
  return new Blob(parts, { type: "application/pdf" });
}
