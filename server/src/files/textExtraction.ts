import { invoke } from "#core/client.ts";
import type { PendingFileText } from "#core/types.ts";
import { blobs } from "#files/blobs.ts";
import { IMAGE_EXTENSIONS } from "#files/fileTypes.ts";
import { appLogger } from "#observability/logger.ts";
import type { Platform } from "#platform/platform.ts";
import type { SpaceWork } from "#platform/spaceWorkType.ts";

const PASS_BUDGET_MS = 10_000;

type TextReader = (platform: Platform, bytes: Buffer) => Promise<string | null>;

async function readPdf(platform: Platform, bytes: Buffer): Promise<string | null> {
  return (await platform.pdf.inspect(bytes))?.markdown ?? null;
}

/** TODO: Run OCR here, off the main thread; until then every image has an empty text. */
async function readImage(_platform: Platform, _bytes: Buffer): Promise<string | null> {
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
  platform: Platform,
  spaceId: string,
  file: PendingFileText,
): Promise<string | null> {
  const read = readerFor(file);
  if (!read) return null;
  const bytes = await blobs.read(spaceId, file.path);
  if (!bytes) return null;
  return read(platform, bytes).catch((error: unknown) => {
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
  async run(platform: Platform, spaceId: string): Promise<void> {
    const deadline = Date.now() + PASS_BUDGET_MS;
    while (Date.now() < deadline) {
      const file = await invoke(spaceId, "files.claimText");
      if (!file) return;
      const text = await extractText(platform, spaceId, file);
      await invoke(spaceId, "files.finishText", { path: file.path, text });
    }
  },
  async nextAt(platform: Platform, spaceId: string): Promise<Date | null> {
    return invoke(spaceId, "files.nextTextAt");
  },
};
