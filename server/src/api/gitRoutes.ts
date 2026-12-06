import * as gitPreview from "./routes/git/preview.ts";
import * as gitSmart from "./routes/git/smart.ts";
import * as documentGit from "./routes/spaces/document-git.ts";
import type { ApiRoute } from "./routes.ts";

export const gitRoutes: ApiRoute[] = [
  { pattern: "/[spaceSlug]/git/[repo]/[...gitPath]", module: gitSmart },

  {
    pattern: "/api/v1/spaces/[spaceId]/documents/[documentId]/git",
    module: documentGit,
  },
  { pattern: "/api/v1/repository/[token]/[...path]", module: gitPreview },
];
