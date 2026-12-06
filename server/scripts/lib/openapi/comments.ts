import type { ApiRouteMethod } from "#api/server/types.ts";
import type { OperationDoc, QueryParameterDoc, RouteDoc } from "./types.ts";

const HANDLER_PATTERN =
  /export const (GET|PUT|POST|DELETE|OPTIONS|HEAD|PATCH|ALL):\s*ApiRouteHandler/g;

const PAGINATION: QueryParameterDoc[] = [
  { name: "limit", description: "Page size.", schema: { type: "integer" } },
  { name: "cursor", description: "Opaque cursor from the previous page's `nextCursor`." },
];

interface ParsedComment {
  summary: string;
  description?: string;
  tags: { name: string; value: string }[];
}

function commentsBefore(source: string, beforeIndex: number): string[] {
  const comments: string[] = [];
  let cursor = beforeIndex;

  for (;;) {
    const gap = source.slice(0, cursor);
    const trailingWhitespace = gap.match(/\s*$/)?.[0].length ?? 0;
    const codeEnd = cursor - trailingWhitespace;
    if (!source.slice(0, codeEnd).endsWith("*/")) break;

    const start = source.lastIndexOf("/**", codeEnd);
    if (start === -1) break;
    comments.unshift(source.slice(start, codeEnd));
    cursor = start;
  }

  return comments;
}

function stripCommentMarkers(raw: string): string[] {
  return raw
    .replace(/^\/\*\*/, "")
    .replace(/\*\/$/, "")
    .split("\n")
    .map((line) => line.replace(/^\s*\*\s?/, "").trimEnd());
}

function parseComment(raw: string): ParsedComment {
  const lines = stripCommentMarkers(raw);
  const tagStart = lines.findIndex((line) => line.trimStart().startsWith("@"));
  const prose = (tagStart === -1 ? lines : lines.slice(0, tagStart))
    .join("\n")
    .trim()
    .split(/\n\s*\n/);
  const tagLines = tagStart === -1 ? [] : lines.slice(tagStart);

  const tags: { name: string; value: string }[] = [];
  for (const line of tagLines) {
    const match = line.trimStart().match(/^@(\S+)\s*(.*)$/);
    if (match) tags.push({ name: match[1], value: match[2].trim() });
  }

  return {
    summary: prose[0]?.replace(/\n/g, " ").trim() ?? "",
    description: prose.slice(1).join("\n\n").trim() || undefined,
    tags,
  };
}

function queryParam(value: string): QueryParameterDoc {
  const match = value.match(/^(\w+)(!)?(?::(string|integer|boolean))?\s+(.*)$/);
  if (!match) throw new Error(`Malformed @query tag: "${value}"`);
  const [, name, required, type, description] = match;
  return {
    name,
    description,
    required: required === "!",
    ...(type && type !== "string" ? { schema: { type } } : {}),
  };
}

function applyTag(
  operation: OperationDoc,
  route: Partial<RouteDoc>,
  tag: { name: string; value: string },
): void {
  switch (tag.name) {
    case "tag":
      route.tag ??= tag.value;
      return;
    case "public":
      route.public = true;
      return;
    case "jobToken":
      route.jobToken = true;
      return;
    case "param": {
      const [name, ...rest] = tag.value.split(/\s+/);
      route.params = { ...route.params, [name]: rest.join(" ") };
      return;
    }
    case "note":
      route.description ??= tag.value;
      return;
    case "query":
      operation.query = [...(operation.query ?? []), queryParam(tag.value)];
      return;
    case "paginated":
      operation.query = [...(operation.query ?? []), ...PAGINATION];
      return;
    case "body":
      operation.requestBody =
        tag.value.trim() === "binary"
          ? { type: "string", format: "binary" }
          : { type: "object", additionalProperties: true };
      return;
    case "body?":
      operation.requestBody = { type: "object", additionalProperties: true };
      operation.requestBodyRequired = false;
      return;
    case "status":
      operation.responseStatus = Number(tag.value);
      return;
    case "media": {
      const mediaType = tag.value === "any" ? "*/*" : tag.value;
      operation.responseMediaType = mediaType;
      if (mediaType !== "application/json") {
        operation.response = { type: "string", format: "binary" };
      }
      return;
    }
    case "response": {
      const [first, ...rest] = tag.value.split(/\s+/);
      const ref = { $ref: first === "array" ? rest.join(" ") : tag.value };
      operation.response = first === "array" ? { type: "array", items: ref } : ref;
      return;
    }
    default:
      throw new Error(`Unknown OpenAPI doc tag: "@${tag.name}"`);
  }
}

function toOperation(parsed: ParsedComment, route: Partial<RouteDoc>): OperationDoc {
  const operation: OperationDoc = { summary: parsed.summary };
  if (parsed.description) operation.description = parsed.description;
  for (const tag of parsed.tags) applyTag(operation, route, tag);
  return operation;
}

export function parseRouteDoc(source: string): RouteDoc | undefined {
  const operations: RouteDoc["operations"] = {};
  const route: Partial<RouteDoc> = { operations };
  let found = false;

  for (const match of source.matchAll(HANDLER_PATTERN)) {
    const method = match[1] as ApiRouteMethod;
    const comments = commentsBefore(source, match.index);
    if (comments.length === 0) continue;
    found = true;

    if (method !== "ALL") {
      operations[method] = toOperation(parseComment(comments.at(-1) as string), route);
      continue;
    }

    for (const raw of comments) {
      const parsed = parseComment(raw);
      const methodTag = parsed.tags.find((tag) => tag.name === "method");
      if (!methodTag) {
        throw new Error(
          "A doc comment above an `ALL`-exporting handler needs `@method NAME`",
        );
      }
      const documentedMethod = methodTag.value.trim().toUpperCase() as ApiRouteMethod;
      const rest = { ...parsed, tags: parsed.tags.filter((tag) => tag !== methodTag) };
      operations[documentedMethod] = toOperation(rest, route);
    }
  }

  if (!found) return undefined;
  if (!route.tag) {
    throw new Error("A documented route handler needs an `@tag` somewhere in the file");
  }
  return route as RouteDoc;
}
