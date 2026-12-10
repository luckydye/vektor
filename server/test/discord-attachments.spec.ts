import { describe, expect, it } from "vitest";
import {
  attachmentInputs,
  classifyAttachments,
  type DiscordAttachment,
} from "#integrations/discordAttachments.ts";

const DISCORD_EPOCH = 1420070400000n;

function snowflake(sentAtMs: number): string {
  return ((BigInt(sentAtMs) - DISCORD_EPOCH) << 22n).toString();
}

const NOW = Date.now();
const FRESH = snowflake(NOW - 60_000);
const STALE = snowflake(NOW - 13 * 60 * 60 * 1000);

const image: DiscordAttachment = {
  url: "https://cdn.discordapp.com/attachments/1/2/photo.png",
  filename: "photo.png",
  content_type: "image/png",
  size: 1_000,
};
const oversizedImage: DiscordAttachment = { ...image, size: 21 * 1024 * 1024 };
const pdf: DiscordAttachment = {
  url: "https://cdn.discordapp.com/attachments/1/3/resume.pdf",
  filename: "resume.pdf",
  content_type: "application/pdf",
  size: 1_200_000,
};
const oversizedFile: DiscordAttachment = { ...pdf, size: 26 * 1024 * 1024 };

describe("classifyAttachments", () => {
  it("splits attachments into inline images and files", () => {
    const { images, files } = classifyAttachments({
      id: FRESH,
      attachments: [pdf, image, oversizedImage],
    });
    expect(images).toEqual([image]);
    expect(files).toEqual([pdf, oversizedImage]);
  });

  it("drops attachments past the age limit so history replay stays bounded", () => {
    const { images, files } = classifyAttachments({
      id: STALE,
      attachments: [image, pdf],
    });
    expect(images).toEqual([]);
    expect(files).toEqual([]);
  });

  it("drops attachments above the file size limit", () => {
    const { images, files } = classifyAttachments({
      id: FRESH,
      attachments: [oversizedFile],
    });
    expect(images).toEqual([]);
    expect(files).toEqual([]);
  });
});

describe("attachmentInputs", () => {
  it("downloads attachments, uploads them to the space, and reports both kinds", async () => {
    const downloads: string[] = [];
    const fetch = (async (url: string) => {
      downloads.push(url);
      return new Response(`bytes of ${url}`, { status: 200 });
    }) as never;

    const uploads: Array<{ url: string; init?: RequestInit }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      uploads.push({ url: String(url), init });
      return Response.json({
        url: "/api/v1/spaces/space/uploads/ab/abcd.pdf",
        key: "ab/abcd.pdf",
      });
    };

    let inputs: Awaited<ReturnType<typeof attachmentInputs>>;
    try {
      inputs = await attachmentInputs(
        { id: "space", name: "Space", jobToken: "token" },
        { id: FRESH, attachments: [image, pdf] },
        fetch,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(downloads).toEqual([image.url, pdf.url]);
    expect(uploads).toHaveLength(2);
    const imageUpload = new URL(String(uploads[0]?.url));
    expect(imageUpload.searchParams.get("filename")).toBe("photo.png");
    expect(new Headers(uploads[0]?.init?.headers).get("content-type")).toBe(
      "image/png",
    );
    const fileUpload = new URL(String(uploads[1]?.url));
    expect(fileUpload.searchParams.get("filename")).toBe("resume.pdf");
    expect(new Headers(uploads[1]?.init?.headers).get("content-type")).toBe(
      "application/pdf",
    );

    expect(inputs.images).toHaveLength(1);
    expect(inputs.images[0]?.name).toBe("photo.png");
    expect(inputs.images[0]?.mediaType).toBe("image/png");
    expect(inputs.images[0]?.data).toBeTruthy();
    expect(inputs.files).toHaveLength(1);
    expect(inputs.files[0]?.name).toBe("resume.pdf");
    expect(inputs.files[0]?.contentType).toBe("application/pdf");
    expect(inputs.files[0]?.size).toBe("bytes of https://cdn.discordapp.com/attachments/1/3/resume.pdf".length);
    expect(inputs.files[0]?.url).toBe("/api/v1/spaces/space/uploads/ab/abcd.pdf");
  });

  it("uploads nothing for a stale message", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      return new Response("x", { status: 200 });
    }) as never;
    const inputs = await attachmentInputs(
      { id: "space", name: "Space", jobToken: "token" },
      { id: STALE, attachments: [image, pdf] },
      fetch,
    );
    expect(calls).toBe(0);
    expect(inputs.images).toEqual([]);
    expect(inputs.files).toEqual([]);
  });
});
