import type { ToolImage } from "@vektorapp/agent";
import { apiRequest, apiResponse, spacePath } from "#agent/toolkit/api.ts";
import type { ApiConfig } from "#agent/toolkit/config.ts";

export async function uploadFile(
  config: ApiConfig,
  file: {
    filename: string;
    bytes: Uint8Array<ArrayBuffer>;
    contentType?: string;
    referenceId?: string;
  },
): Promise<{ key: string; url: string }> {
  const { filename, referenceId } = file;
  return (await apiRequest(
    config,
    spacePath(config, "/uploads", { filename, referenceId }),
    {
      method: "POST",
      body: file.bytes,
      headers: { "Content-Type": file.contentType ?? "application/octet-stream" },
    },
  )) as { key: string; url: string };
}

/** `upload` is an upload's key or url. */
export async function readUpload(
  config: ApiConfig,
  upload: string,
): Promise<Buffer<ArrayBuffer>> {
  const path = upload.includes("/uploads/")
    ? new URL(upload, config.apiUrl).pathname
    : spacePath(config, `/uploads/${upload}`);
  const response = await apiResponse(config, path, { headers: { Accept: "*/*" } });
  return Buffer.from(await response.arrayBuffer());
}

/** Chat history loads images again by their upload key, so every image a tool shows is stored. */
export async function uploadedImage(
  config: ApiConfig,
  image: {
    filename: string;
    bytes: Uint8Array<ArrayBuffer>;
    mediaType?: ToolImage["mediaType"];
    description: string;
    meta?: unknown;
  },
): Promise<ToolImage> {
  const { filename, bytes, mediaType = "image/png", description, meta } = image;
  const { key } = await uploadFile(config, { filename, bytes, contentType: mediaType });
  return {
    kind: "image",
    mediaType,
    data: Buffer.from(bytes).toString("base64"),
    key,
    description,
    ...(meta === undefined ? {} : { meta }),
  };
}
