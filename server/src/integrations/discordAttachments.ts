import type { ChatImage } from "@vektorapp/agent";
import { fetchApiByUrl } from "#agent/toolkit/api.ts";
import type { AgentSpace } from "#agent/toolkit/config.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";
import { getLocalOrigin } from "#config";
import type { SafeFetch } from "#utils/ssrf.ts";

const IMAGE_MEDIA_TYPES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_AGE_MS = 12 * 60 * 60 * 1000;
const DISCORD_EPOCH = 1420070400000n;

export interface DiscordAttachment {
  url: string;
  filename: string;
  content_type?: string;
  size: number;
}

export interface DiscordAttachmentInputs {
  /** Downloaded, uploaded to the space, and handed to the model inline. */
  images: Array<ChatImage & { name: string; url: string }>;
  /** Downloaded and uploaded to the space; the model reads them with read_file. */
  files: Array<{ name: string; contentType: string; size: number; url: string }>;
}

export function isImageAttachment(attachment: DiscordAttachment): boolean {
  return IMAGE_MEDIA_TYPES.has(attachment.content_type ?? "");
}

/**
 * Split a message's attachments into the inline-image kind and the file kind,
 * both bounded by age so replaying channel history does not re-download
 * attachments forever. An image too large to show inline arrives as a file.
 */
export function classifyAttachments(message: {
  id: string;
  attachments?: DiscordAttachment[];
}): { images: DiscordAttachment[]; files: DiscordAttachment[] } {
  const sentAt = Number((BigInt(message.id) >> 22n) + DISCORD_EPOCH);
  if (Date.now() - sentAt > MAX_ATTACHMENT_AGE_MS) {
    return { images: [], files: [] };
  }
  const attachments = message.attachments ?? [];
  const images = attachments.filter(
    (attachment) => isImageAttachment(attachment) && attachment.size <= MAX_IMAGE_BYTES,
  );
  const files = attachments.filter(
    (attachment) =>
      attachment.size <= MAX_FILE_BYTES &&
      !(isImageAttachment(attachment) && attachment.size <= MAX_IMAGE_BYTES),
  );
  return { images, files };
}

export async function attachmentInputs(
  space: AgentSpace,
  message: { id: string; attachments?: DiscordAttachment[] },
  fetch: SafeFetch,
): Promise<DiscordAttachmentInputs> {
  const { images, files } = classifyAttachments(message);
  return {
    images: await Promise.all(
      images.map(async (attachment) => {
        const bytes = await download(fetch, attachment);
        const mediaType = attachment.content_type as ChatImage["mediaType"];
        return {
          name: attachment.filename,
          mediaType,
          data: bytes.toString("base64"),
          url: await upload(space, attachment.filename, bytes, mediaType),
        };
      }),
    ),
    files: await Promise.all(
      files.map(async (attachment) => {
        const bytes = await download(fetch, attachment);
        const contentType = attachment.content_type ?? "application/octet-stream";
        return {
          name: attachment.filename,
          contentType,
          size: bytes.length,
          url: await upload(space, attachment.filename, bytes, contentType),
        };
      }),
    ),
  };
}

async function download(
  fetch: SafeFetch,
  attachment: DiscordAttachment,
): Promise<Buffer<ArrayBuffer>> {
  const res = await fetch(attachment.url, { method: "GET" });
  if (!res.ok) {
    throw new Error(
      `Discord attachment download failed (${res.status}): ${attachment.filename}`,
    );
  }
  return Buffer.from(await res.arrayBuffer());
}

async function upload(
  space: AgentSpace,
  filename: string,
  bytes: Buffer<ArrayBuffer>,
  contentType: string,
): Promise<string> {
  const { url } = await uploadFile(
    {
      fetchApi: fetchApiByUrl,
      apiUrl: getLocalOrigin(),
      spaceId: space.id,
      jobToken: space.jobToken,
    },
    { filename, bytes, contentType },
  );
  return url;
}
