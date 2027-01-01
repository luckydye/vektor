export type CoreErrorKind =
  | "not_found"
  | "conflict"
  | "readonly"
  | "invalid"
  | "schema"
  | "quota"
  | "other";

export interface ParsedCoreError {
  kind: CoreErrorKind;
  message: string;
}

const PREFIXES: ReadonlyArray<readonly [string, CoreErrorKind]> = [
  ["not found: ", "not_found"],
  ["conflict: ", "conflict"],
  ["readonly: ", "readonly"],
  ["invalid: ", "invalid"],
  ["schema: ", "schema"],
  ["quota exceeded: ", "quota"],
];

export function parseCoreError(error: unknown): ParsedCoreError {
  const raw = error instanceof Error ? error.message : String(error);
  for (const [prefix, kind] of PREFIXES) {
    if (raw.startsWith(prefix)) {
      return { kind, message: raw.slice(prefix.length) };
    }
  }
  return { kind: "other", message: raw };
}
