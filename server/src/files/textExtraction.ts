import { invoke } from "#core/client.ts";
import type { PendingFileText } from "#core/types.ts";
import type { SpaceStore } from "#db/client/store.ts";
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
  store: SpaceStore,
  file: PendingFileText,
): Promise<string | null> {
  const read = readerFor(file);
  if (!read) return null;
  const bytes = await blobs.read(store.spaceId, file.path);
  if (!bytes) return null;
  return read(store.platform, bytes).catch((error: unknown) => {
    appLogger.warn("Failed to extract text from an upload", {
      spaceId: store.spaceId,
      path: file.path,
      error,
    });
    return null;
  });
}

/** Extracts the text of uploads the core cannot read itself. */
export const textExtractionWork: SpaceWork = {
  name: "text extraction",
  async run(store: SpaceStore): Promise<void> {
    const deadline = Date.now() + PASS_BUDGET_MS;
    while (Date.now() < deadline) {
      const file = await invoke(store, "files.claimText");
      if (!file) return;
      const text = await extractText(store, file);
      await invoke(store, "files.finishText", { path: file.path, text });
    }
  },
  async nextAt(store: SpaceStore): Promise<Date | null> {
    return invoke(store, "files.nextTextAt");
  },
};
