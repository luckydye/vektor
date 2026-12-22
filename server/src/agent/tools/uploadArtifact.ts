import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { uploadFile } from "#agent/toolkit/uploads.ts";

const MAX_MB = 25;

export const uploadArtifact: VektorTool = {
  name: "upload_artifact",
  description:
    "Upload a file from this machine (a screenshot, image, video, PDF, …) to the current space. " +
    "Returns {url, key, name, type, size}. Put the url in your reply: markdown ![description](url) shows an image " +
    "inline, and [name](url) links any other file. Use this to send screenshots or generated files to the user, " +
    "instead of inlining their contents.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Absolute path of the local file to upload, e.g. /tmp/screenshot.png.",
      },
      filename: {
        type: "string",
        description: "Name to store it under. Defaults to the file's own name.",
      },
      contentType: {
        type: "string",
        description: "MIME type. Guessed from the file name when omitted.",
      },
    },
    required: ["path"],
  },
  available: (config) => config.localFiles === true,
  async run(args, config) {
    const path = expectString(args, "path");
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) throw new Error(`No file at ${path}`);
    const { size } = info;
    const megabytes = size / 1024 / 1024;
    if (megabytes > MAX_MB) {
      throw new Error(
        `File is ${Math.ceil(megabytes)} MB; uploads are limited to ${MAX_MB} MB.`,
      );
    }
    const file = Bun.file(path);
    const name = expectString(args, "filename", { optional: true }) ?? basename(path);
    const type =
      expectString(args, "contentType", { optional: true }) ||
      file.type ||
      "application/octet-stream";
    const uploaded = await uploadFile(config, {
      filename: name,
      bytes: await file.bytes(),
      contentType: type,
    });
    return { ...uploaded, name, type, size };
  },
};
