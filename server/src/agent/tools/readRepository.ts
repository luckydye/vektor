import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

const VIEWS: Record<string, string> = {
  overview: "overview",
  tree: "tree",
  file: "blob",
  log: "log",
};

export const readRepository: VektorTool = {
  name: "read_repository",
  description:
    'Read a repository document (type "repository"): its git history and files. view "overview" gives the ' +
    'branches and head commit, "tree" lists a directory, "file" returns a file\'s text (null for binary), "log" the commits.',
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string", description: "Repository document id" },
      view: { type: "string", enum: ["overview", "tree", "file", "log"] },
      path: {
        type: "string",
        description: 'File or directory path; "" is the root.',
      },
      rev: { type: "string", description: "Branch, tag or commit (default main)." },
    },
    required: ["documentId", "view"],
  },
  run(args, config) {
    const documentId = expectString(args, "documentId");
    const view = expectString(args, "view");
    if (!VIEWS[view]) throw new Error(`Unknown view "${view}"`);
    return spaceRequest(config, `/documents/${encodeURIComponent(documentId)}/git`, {
      query: {
        view: VIEWS[view],
        path: typeof args.path === "string" ? args.path : undefined,
        rev: expectString(args, "rev", { optional: true }),
      },
    });
  },
};
