import { describe, expect, it } from "vitest";
import { extractFileText } from "#files/extractText.ts";
import { nativePdfReader } from "#platform/bun/pdf.ts";
import { minimalPdf } from "./helpers/pdf.ts";

describe("native pdf addon", () => {
  it("classifies a text PDF and extracts its markdown", async () => {
    const bytes = Buffer.from(
      minimalPdf([
        "BT /F1 24 Tf 72 720 Td (Hello Vektor) Tj ET",
        "BT /F1 14 Tf 72 680 Td (Second line of the CV) Tj ET",
      ]),
    );

    const inspection = await nativePdfReader.inspect(bytes);
    expect(inspection).not.toBeNull();
    expect(inspection?.pdfType).toBe("text_based");
    expect(inspection?.pageCount).toBe(1);
    expect(inspection?.needsOcr).toBe(false);
    expect(inspection?.markdown).toContain("Hello Vektor");
    expect(inspection?.markdown).toContain("Second line of the CV");
  });

  it("renders a page to a PNG bounded by the requested width", async () => {
    const bytes = Buffer.from(
      minimalPdf(["BT /F1 24 Tf 72 720 Td (Render me) Tj ET"]),
    );

    const page = await nativePdfReader.renderPage(bytes, 1, 800);
    expect(page).not.toBeNull();
    expect(page?.pageCount).toBe(1);
    expect(page?.width).toBeLessThanOrEqual(800);
    expect(page?.height ?? 0).toBeGreaterThan(0);
    const png = page?.png ?? new Uint8Array();
    expect(png.length).toBeGreaterThan(1000);
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("rejects out-of-range pages", async () => {
    const bytes = Buffer.from(minimalPdf(["BT /F1 12 Tf 72 700 Td (x) Tj ET"]));
    await expect(nativePdfReader.renderPage(bytes, 5, 800)).rejects.toThrow(/out of range/);
  });

  it("routes PDF uploads to the native extractor and other files to the built-ins", async () => {
    const pdfBytes = Buffer.from(
      minimalPdf(["BT /F1 20 Tf 72 710 Td (Indexed CV text) Tj ET"]),
    );
    expect(await extractFileText(nativePdfReader, pdfBytes, "cv.pdf", "application/pdf")).toContain(
      "Indexed CV text",
    );
    expect(await extractFileText(nativePdfReader, Buffer.from("plain body"), "notes.txt", "text/plain")).toBe(
      "plain body",
    );
  });
});
