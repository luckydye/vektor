import { uploadFile, type AgentSpace } from "#agent/tools.ts";
import type { ChatImage } from "#api/provider/types.ts";
import { getLocalOrigin } from "#config";
import type { SafeFetch } from "#utils/ssrf.ts";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_ATTACHMENT_AGE_MS = 12 * 60 * 60 * 1000;

export interface ChatAttachment {
  url: string;
  name: string;
  contentType?: string;
  size: number;
}

export interface ChatAttachmentInputs {
  /** Downloaded, uploaded to the space, and handed to the model inline. */
  images: Array<ChatImage & { name: string; url: string }>;
  /** Downloaded and uploaded to the space; the model reads them with read_file. */
  files: Array<{ name: string; contentType: string; size: number; url: string }>;
}

function imageMediaType(contentType: string | undefined): ChatImage["mediaType"] | null {
  switch ((contentType ?? "").toLowerCase().trim()) {
    case "image/jpeg":
    case "image/jpg":
      return "image/jpeg";
    case "image/png":
      return "image/png";
    case "image/gif":
      return "image/gif";
    case "image/webp":
      return "image/webp";
    default:
      return null;
  }
}

export function isImageAttachment(attachment: ChatAttachment): boolean {
  return imageMediaType(attachment.contentType) !== null;
}

/**
 * Split a message's attachments into the inline-image kind and the file kind,
 * both bounded by age so replaying channel history does not re-download
 * attachments forever. An image too large to show inline arrives as a file.
 */
export function classifyAttachments(
  attachments: ChatAttachment[],
  sentAt: number,
): { images: ChatAttachment[]; files: ChatAttachment[] } {
  if (Date.now() - sentAt > MAX_ATTACHMENT_AGE_MS) {
    return { images: [], files: [] };
  }
  const images = attachments.filter(
    (attachment) =>
      isImageAttachment(attachment) && attachment.size <= MAX_IMAGE_BYTES,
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
  attachments: ChatAttachment[],
  sentAt: number,
  fetch: SafeFetch,
  headers?: Record<string, string>,
): Promise<ChatAttachmentInputs> {
  const { images, files } = classifyAttachments(attachments, sentAt);
  return {
    images: await Promise.all(
      images.map(async (attachment) => {
        const bytes = await download(fetch, attachment, headers);
        const mediaType = imageMediaType(
          attachment.contentType,
        ) as ChatImage["mediaType"];
        return {
          name: attachment.name,
          mediaType,
          data: bytes.toString("base64"),
          url: await upload(space, attachment.name, bytes, mediaType),
        };
      }),
    ),
    files: await Promise.all(
      files.map(async (attachment) => {
        const bytes = await download(fetch, attachment, headers);
        const contentType = attachment.contentType ?? "application/octet-stream";
        return {
          name: attachment.name,
          contentType,
          size: bytes.length,
          url: await upload(space, attachment.name, bytes, contentType),
        };
      }),
    ),
  };
}

async function download(
  fetch: SafeFetch,
  attachment: ChatAttachment,
  headers: Record<string, string> | undefined,
): Promise<Buffer> {
  const res = await fetch(attachment.url, {
    method: "GET",
    ...(headers ? { headers } : {}),
  });
  if (!res.ok) {
    throw new Error(
      `Attachment download failed (${res.status}): ${attachment.name}`,
    );
  }
  return Buffer.from(await res.arrayBuffer());
}

async function upload(
  space: AgentSpace,
  filename: string,
  bytes: Buffer,
  contentType: string,
): Promise<string> {
  const upload = (await uploadFile(
    { apiUrl: getLocalOrigin(), spaceId: space.id, jobToken: space.jobToken },
    { filename, contentBase64: bytes.toString("base64"), contentType },
  )) as { url: string };
  return upload.url;
}
