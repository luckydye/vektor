import { spaceRequest } from "#agent/toolkit/api.ts";
import { expectNumber, expectString } from "#agent/toolkit/arguments.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const querySeries: VektorTool = {
  name: "query_series",
  description:
    "Read a time series over [from, to). Without `select` it returns raw points {ts, type, fields}, newest " +
    "first with `order` and paged with `limit` and `cursor`. With `select` it aggregates into buckets of " +
    "`every` ms, optionally grouped by a field: count/sum/avg/min/max/first/last per bucket.",
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Series name" },
      from: { type: "integer", description: "Range start, epoch ms, inclusive" },
      to: { type: "integer", description: "Range end, epoch ms, exclusive" },
      select: {
        type: "array",
        minItems: 1,
        maxItems: 32,
        description:
          'Aggregates, e.g. [{"fn":"count"},{"fn":"avg","column":"speed"}]. Every fn but count needs a column. Omit for raw points.',
        items: {
          type: "object",
          properties: {
            fn: {
              type: "string",
              enum: ["count", "sum", "avg", "min", "max", "first", "last"],
            },
            column: { type: "string" },
          },
          required: ["fn"],
        },
      },
      every: {
        type: "integer",
        description:
          "Bucket width in ms (with select). Omit for one bucket over the whole range.",
      },
      groupBy: {
        type: "string",
        description: "Field to group buckets by (with select)",
      },
      filter: {
        type: "string",
        description:
          "Terms ANDed together, e.g. `level:error -host:a speed:>=30 msg:*timeout*`.",
      },
      order: {
        type: "string",
        enum: ["asc", "desc"],
        description: "Raw points only: `desc` reads newest first (default asc).",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 10000,
        description: "Raw points per page (default 100)",
      },
      cursor: {
        type: "string",
        description: "Raw points only: cursor returned by the previous page",
      },
    },
    required: ["name", "from", "to"],
  },
  run(args, config) {
    const path = `/series/${encodeURIComponent(expectString(args, "name"))}`;
    const range = {
      from: expectNumber(args, "from"),
      to: expectNumber(args, "to"),
      filter: expectString(args, "filter", { optional: true }),
    };
    if (args.select === undefined) {
      return spaceRequest(config, `${path}/points`, {
        query: {
          ...range,
          order: expectString(args, "order", { optional: true }),
          limit: expectNumber(args, "limit", { optional: true }) ?? 100,
          cursor: expectString(args, "cursor", { optional: true }),
        },
      });
    }
    const groupBy = expectString(args, "groupBy", { optional: true });
    return spaceRequest(config, `${path}/query`, {
      method: "POST",
      body: {
        ...range,
        every: expectNumber(args, "every", { optional: true }),
        groupBy: groupBy ? { column: groupBy } : undefined,
        select: args.select,
      },
    });
  },
};
