import { spaceRequest } from "#agent/toolkit/api.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";
import type { JobDefinition } from "#extensions/manifest.ts";

export const listExtensions: VektorTool = {
  name: "list_extensions",
  description:
    "List the enabled extensions in the current space with the jobs each defines: id, name, description, inputs and outputs. " +
    'A workflow script calls a job as `await runJob("<extensionId>", "<jobId>", inputs)`; use only job ids listed here.',
  inputSchema: { type: "object", properties: {} },
  async run(_args, config) {
    const { extensions } = await spaceRequest<{
      extensions: Array<{
        id: string;
        name: string;
        description?: string;
        enabled: boolean;
        jobs?: JobDefinition[];
      }>;
    }>(config, "/extensions");
    return {
      extensions: extensions
        .filter((extension) => extension.enabled)
        .map(({ id, name, description, jobs }) => ({
          id,
          name,
          description,
          jobs: (jobs ?? []).map(({ entry: _entry, ...job }) => job),
        })),
    };
  },
};
