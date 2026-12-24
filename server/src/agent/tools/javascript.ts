import { isToolImage, javascriptTool, type WorkspaceOptions } from "@vektorapp/agent";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { toolWorkspace } from "#agent/toolkit/workspace.ts";
import { callTool } from "#agent/tools/index.ts";

export const javascript = javascriptTool(
  "`vektor(name, args)` calls any Vektor tool; prefer it over `input` for data that is already in " +
    "Vektor. Use it when one result feeds many calls (every row of a database, each uploaded file). " +
    "The `code` recipe has examples.",
);

type ScriptFunctions = NonNullable<
  NonNullable<WorkspaceOptions["javascript"]>["functions"]
>;

/** The functions Vektor adds to scripts. They read `configRef` on every call, as it outlives a turn. */
export function javascriptFunctions(configRef: { current: ToolConfig }): ScriptFunctions {
  return (bash) => ({
    vektor: async (name, args) => {
      const result = await callTool(
        configRef.current,
        String(name),
        args ?? {},
        toolWorkspace(bash.fs, () => bash.getCwd()),
      );
      if (!isToolImage(result)) return result;
      const { kind, key, description, meta } = result;
      return { kind, key, description, ...(meta === undefined ? {} : { meta }) };
    },
  });
}
