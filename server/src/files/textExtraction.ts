import { invoke } from "#core/client.ts";
import type { PendingFileText } from "#core/types.ts";
import { blobs } from "#files/blobs.ts";
import { IMAGE_EXTENSIONS } from "#files/fileTypes.ts";
import type { PdfReader } from "#files/pdf.ts";
import { appLogger } from "#observability/logger.ts";
import type { Services } from "#services/services.ts";
import type { SpaceWork } from "#services/spaceWorkType.ts";

const PASS_BUDGET_MS = 10_000;

type TextReader = (bytes: Buffer, pdf: PdfReader) => Promise<string | null>;

async function readPdf(bytes: Buffer, pdf: PdfReader): Promise<string | null> {
  return (await pdf.inspect(bytes))?.markdown ?? null;
}

/** TODO: Run OCR here, off the main thread; until then every image has an empty text. */
async function readImage(): Promise<string | null> {
  return "";
}

function readerFor(file: PendingFileText): TextReader | null {
  const extension = file.originalName.split(".").pop()?.toLowerCase() ?? "";
  if (file.mimeType === "application/pdf" || extension === "pdf") return readPdf;
  if (file.mimeType?.startsWith("image/") || IMAGE_EXTENSIONS.includes(extension)) {
    return readImage;
  }
  return null;
}

async function extractText(
  pdf: PdfReader,
  spaceId: string,
  file: PendingFileText,
): Promise<string | null> {
  const read = readerFor(file);
  if (!read) return null;
  const bytes = await blobs.read(spaceId, file.path);
  if (!bytes) return null;
  return read(bytes, pdf).catch((error: unknown) => {
    appLogger.warn("Failed to extract text from an upload", {
      spaceId,
      path: file.path,
      error,
    });
    return null;
  });
}

/** Extracts the text of uploads the core cannot read itself. */
export const textExtractionWork: SpaceWork = {
  name: "text extraction",
  async run(services: Services, spaceId: string): Promise<void> {
    const deadline = Date.now() + PASS_BUDGET_MS;
    while (Date.now() < deadline) {
      const file = await invoke(spaceId, "files.claimText");
      if (!file) return;
      const text = await extractText(services.pdf, spaceId, file);
      await invoke(spaceId, "files.finishText", { path: file.path, text });
    }
  },
  async nextAt(services: Services, spaceId: string): Promise<Date | null> {
    return invoke(spaceId, "files.nextTextAt");
  },
};
