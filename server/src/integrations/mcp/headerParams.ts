import { isRecord } from "./protocol.ts";

/** An argument the server wants repeated in a request header (`x-mcp-header`). */
type HeaderParam = { path: string[]; name: string };

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function headerParams(schema: unknown, path: string[] = []): HeaderParam[] {
  if (!isRecord(schema)) return [];
  const own: HeaderParam[] = [];
  const name = schema["x-mcp-header"];
  if (name !== undefined) {
    if (path.length === 0 || typeof name !== "string" || !HEADER_NAME.test(name)) {
      throw new Error(`Invalid x-mcp-header at ${path.join(".") || "the root"}`);
    }
    own.push({ path, name });
  }
  const properties = isRecord(schema.properties) ? schema.properties : {};
  return [
    ...own,
    ...Object.entries(properties).flatMap(([key, child]) =>
      headerParams(child, [...path, key]),
    ),
  ];
}

export function headerValue(value: string): string {
  const plain =
    /^[\x20-\x7E\t]+$/.test(value) &&
    value.trim() === value &&
    !(value.startsWith("=?base64?") && value.endsWith("?="));
  return plain ? value : `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export function headersFromArguments(
  schema: unknown,
  args: Record<string, unknown>,
): Record<string, string> {
  return Object.fromEntries(
    headerParams(schema).flatMap(({ path, name }) => {
      const value = path.reduce<unknown>(
        (current, key) => (isRecord(current) ? current[key] : undefined),
        args,
      );
      if (value === undefined || value === null) return [];
      if (typeof value === "object") {
        throw new Error(`${path.join(".")} must be a single value`);
      }
      return [[`Mcp-Param-${name}`, headerValue(String(value))]];
    }),
  );
}
