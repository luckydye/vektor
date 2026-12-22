import { spaceRequest } from "#agent/toolkit/api.ts";
import { assertObject, expectString } from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import { readUpload } from "#agent/toolkit/uploads.ts";

export const commitFiles: VektorTool = {
  name: "commit_files",
  description:
    'Commit files to a repository document (type "repository"; create one with write_document, type "repository", content ""). ' +
    "Use it for artifacts: websites (index.html at the root is previewed live beside the chat), images, documents, decks. " +
    "Every call is one commit on the branch and is visible at once; commit after each meaningful step. " +
    "Returns {commit, parent, branch}.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Repository document id" },
      message: { type: "string", description: "Commit message" },
      files: {
        type: "array",
        description:
          "Each {path} with exactly one of: content (text), base64 (binary bytes), " +
          "upload (an upload url or key from this space, e.g. a generated image), or delete: true.",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            content: { type: "string" },
            base64: { type: "string" },
            upload: { type: "string" },
            delete: { type: "boolean" },
          },
          required: ["path"],
        },
      },
      branch: { type: "string", description: "Branch to commit to (default main)." },
      parent: {
        type: "string",
        description:
          "Commit id you built on; the commit is refused if the branch has moved since.",
      },
      replace: {
        type: "boolean",
        description: "Make files the complete tree, dropping every file not listed.",
      },
    },
    required: ["documentId", "message", "files"],
  },
  async run(args, config) {
    const documentId = expectString(args, "documentId");
    if (!Array.isArray(args.files)) throw new Error("files must be an array");
    const files = await Promise.all(
      args.files.map((entry) => committedFile(config, entry)),
    );
    return await spaceRequest(
      config,
      `/documents/${encodeURIComponent(documentId)}/git`,
      {
        method: "POST",
        body: {
          message: expectString(args, "message"),
          branch: expectString(args, "branch", { optional: true }),
          parent: expectString(args, "parent", { optional: true }),
          replace: args.replace === true,
          files,
        },
      },
    );
  },
};

async function committedFile(config: ToolConfig, entry: unknown) {
  const file = assertObject(entry, "file");
  const path = expectString(file, "path");
  if (file.delete === true) return { path, delete: true };
  if (typeof file.content === "string") return { path, content: file.content };
  if (typeof file.base64 === "string") return { path, base64: file.base64 };
  if (typeof file.upload === "string") {
    return { path, base64: (await readUpload(config, file.upload)).toString("base64") };
  }
  throw new Error(`${path} needs content, base64, upload or delete`);
}
