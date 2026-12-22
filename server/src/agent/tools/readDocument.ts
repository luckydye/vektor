import { spaceRequest } from "#agent/toolkit/api.ts";
import {
  expectNumber,
  expectString,
  expectStringArray,
} from "#agent/toolkit/arguments.ts";
import type { ToolConfig } from "#agent/toolkit/config.ts";
import { hideInternalProperties, isHiddenProperty } from "#agent/toolkit/properties.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const readDocument: VektorTool = {
  name: "read_document",
  description:
    "Read a document by ID or slug. Without rev it returns {document, space} with the live draft, one HTML block per line " +
    "(the line numbers edit_document uses); this needs editor access. A database also returns its columns. " +
    "Output past about 6000 characters is cut in the middle.",
  inputSchema: {
    type: "object",
    properties: {
      documentId: { type: "string" },
      properties: {
        type: "array",
        items: { type: "string" },
        description:
          'Hidden "_"-prefixed properties to include, e.g. ["_schema"]; the others are always returned.',
      },
      rev: {
        type: "number",
        description:
          "Historical revision (1 or higher); returns {revision: {rev, content}}. Omit to read the live draft.",
      },
    },
    required: ["documentId"],
  },
  async run(args, config) {
    const documentId = expectString(args, "documentId");
    const rev = expectNumber(args, "rev", { optional: true });
    const response = await spaceRequest<{
      document?: { id: string; type?: string; properties: Record<string, unknown> };
    }>(config, `/documents/${encodeURIComponent(documentId)}`, {
      query: rev === undefined ? { live: "true" } : { rev },
    });
    const visible = hideInternalProperties(
      response,
      expectStringArray(args, "properties"),
    );
    return response.document?.type === "database"
      ? {
          ...(visible as object),
          columns: await databaseColumns(config, response.document),
        }
      : visible;
  },
};

async function databaseColumns(
  config: ToolConfig,
  database: { id: string; properties: Record<string, unknown> },
): Promise<Array<{ name: string; type: string | null }>> {
  const schema = database.properties._schema;
  if (typeof schema === "string" && schema) {
    const { columns } = JSON.parse(schema) as {
      columns: Array<{ name: string; type: string }>;
    };
    return columns.map(({ name, type }) => ({ name, type }));
  }

  const { properties } = await spaceRequest<{
    properties: Array<{ name: string; type: string | null }>;
  }>(config, "/properties", { query: { parentId: database.id } });
  return properties.filter(
    ({ name }) => !isHiddenProperty(name) && name.toLowerCase() !== "title",
  );
}
