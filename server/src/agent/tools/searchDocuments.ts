import { spaceRequest } from "#agent/toolkit/api.ts";
import {
  expectNumber,
  expectString,
  expectStringArray,
} from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const searchDocuments: VektorTool = {
  name: "search_documents",
  description:
    "Find documents in the current Vektor space, by text (q), property filters, parent, or any " +
    "combination; at least one is required. Without q it browses: filters pick a document type " +
    '({"key":"_type","value":"database"}), a last-update range ({"key":"_date","value":"week"}) or any ' +
    "property. parentId alone lists a document's children, such as a database's rows. " +
    "Date ranges over properties (e.g. a database's date column) go in filters, not in q. " +
    'Results can include uploaded files (type "file", id is the file path, fileUrl set); read them with read_file.',
  inputSchema: {
    type: "object",
    properties: {
      q: {
        type: "string",
        description: "Search text. Omit to browse by filters or parent.",
      },
      limit: {
        type: "number",
        description: "Results per page (default 20): at most 100 with q, 500 without it.",
      },
      cursor: {
        type: "string",
        description:
          "nextCursor returned by a previous search_documents call. Omit for the first page.",
      },
      parentId: {
        type: "string",
        description: "Only direct children of this document, e.g. a database's rows.",
      },
      properties: {
        type: "array",
        items: { type: "string" },
        description:
          'Properties to include for each document, e.g. ["Start","End"]; none are returned without this. Ask only for what the answer needs.',
      },
      filters: {
        type: "array",
        description:
          "All must match. {key, value} matches a property equal to value, ignoring case; a list property matches if any item does; " +
          "null matches any non-empty value. " +
          "{key, from, before} matches a property whose value is a date at or after from and before before; either bound may be omitted. " +
          'Bounds are dates like "2026-09-28" or "2026-09-28T09:00:00+02:00". ' +
          'Reserved keys (value only): "_type" is the document type, "_date" the last update: "today", "week", "month", "older" or "2026-09-01/2026-09-30".',
        items: {
          type: "object",
          properties: {
            key: { type: "string" },
            value: { type: ["string", "null"] },
            from: { type: "string" },
            before: { type: "string" },
          },
          required: ["key"],
        },
      },
    },
  },
  maxResultChars: 30_000,
  async run(args, config) {
    const q = expectString(args, "q", { optional: true });
    const parentId = expectString(args, "parentId", { optional: true });
    const wanted = new Set(
      ["title", ...(expectStringArray(args, "properties") ?? [])].map((key) =>
        key.toLowerCase(),
      ),
    );
    const { results, nextCursor } = await spaceRequest<{
      results: Array<Record<string, unknown> & { properties: Record<string, unknown> }>;
      nextCursor: string | null;
    }>(config, "/search", {
      query: {
        q,
        limit: expectNumber(args, "limit", { optional: true }),
        cursor: expectString(args, "cursor", { optional: true }),
        parentId,
        filters: args.filters === undefined ? undefined : JSON.stringify(args.filters),
      },
    });
    return {
      results: results.map((doc) => ({
        id: doc.id,
        type: doc.type ?? "document",
        parentId: parentId ? undefined : (doc.parentId ?? undefined),
        updatedAt: doc.updatedAt,
        properties: Object.fromEntries(
          Object.entries(doc.properties).filter(([key]) => wanted.has(key.toLowerCase())),
        ),
        snippet: q === undefined ? undefined : doc.snippet || undefined,
        fileUrl: doc.fileUrl,
      })),
      nextCursor,
    };
  },
};
