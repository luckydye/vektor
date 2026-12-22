import { javascriptTool } from "@vektorapp/agent";

export const javascript = javascriptTool(
  "`vektor(name, args)` calls any Vektor tool; prefer it over `input` for data that is already in " +
    "Vektor. The `code` recipe has examples.",
);
