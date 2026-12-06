export type DocumentPropertyValue = string | string[];
export type DocumentProperties = Record<string, DocumentPropertyValue>;

export type DocumentPropertyPatchValue =
  | null
  | string
  | string[]
  | number
  | boolean
  | Array<string | number | boolean | null>
  | {
      value: unknown;
      type?: string | null;
    };

export type DocumentPropertyPatch = Record<string, DocumentPropertyPatchValue>;

export type DocumentPropertyPatchOperation =
  | { kind: "delete"; key: string }
  | {
      kind: "update";
      key: string;
      value: DocumentPropertyValue;
      type: string | null | undefined;
    };

export function canonicalPropertyKey(key: string): string {
  const trimmed = key.trim();
  return trimmed.startsWith("_") ? trimmed : trimmed.toLowerCase();
}

const APP_OWNED_PROPERTY_KEYS = [
  "title",
  "category",
  "collection",
  "layout",
  "gridtype",
  "headerImage",
  "pinned",
  "pinnedOrder",
];

const appOwnedPropertyKeys = new Map(
  APP_OWNED_PROPERTY_KEYS.map((key) => [canonicalPropertyKey(key), key]),
);

export function storedPropertyKey(key: string): string {
  const trimmed = key.trim();
  return appOwnedPropertyKeys.get(canonicalPropertyKey(trimmed)) ?? trimmed;
}

export const DOCUMENT_TYPE_FILTER_KEY = "_type";
export const DATE_FILTER_KEY = "_date";

export const HIDDEN_DOCUMENT_PROPERTY_KEYS = [
  "title",
  "category",
  "layout",
  "gridtype",
  "parentid",
  "headerimage",
  "pinned",
  "pinnedorder",
];

export function isHiddenDocumentPropertyKey(key: string): boolean {
  return HIDDEN_DOCUMENT_PROPERTY_KEYS.includes(key.toLowerCase()) || key.startsWith("_");
}

export const RESERVED_DOCUMENT_PROPERTY_KEYS = ["__proto__", "constructor", "prototype"];

export function isReservedDocumentPropertyKey(key: string): boolean {
  return RESERVED_DOCUMENT_PROPERTY_KEYS.includes(key);
}

export class ReservedDocumentPropertyKeyError extends Error {}

export class InvalidDocumentPropertyPatchError extends Error {}

export function assertWritableDocumentPropertyKey(key: string): void {
  if (isReservedDocumentPropertyKey(key)) {
    throw new ReservedDocumentPropertyKeyError(
      `Property key "${key}" is reserved and cannot be used`,
    );
  }
}

export function parseStoredPropertyValue(value: string): DocumentPropertyValue {
  if (!value.startsWith("[")) return value;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item));
    }
  } catch {}

  return value;
}

export function serializePropertyValue(value: unknown): string {
  if (Array.isArray(value)) {
    return JSON.stringify(value.map((item) => String(item)));
  }

  if (value === null || value === undefined) {
    return "";
  }

  return String(value);
}

export function normalizeDocumentPropertyPatch(
  patch: DocumentPropertyPatch,
): DocumentPropertyPatchOperation[] {
  const operations = Object.entries(patch).map<DocumentPropertyPatchOperation>(
    ([rawKey, patchValue]) => {
      const key = storedPropertyKey(rawKey);
      if (!key) {
        throw new InvalidDocumentPropertyPatchError(
          "Property key is required and must be a non-empty string",
        );
      }

      if (patchValue === null) return { kind: "delete", key };
      assertWritableDocumentPropertyKey(key);

      let rawValue: unknown = patchValue;
      let type: string | null | undefined;
      if (typeof patchValue === "object" && !Array.isArray(patchValue)) {
        if (!("value" in patchValue)) {
          throw new InvalidDocumentPropertyPatchError(
            `Property "${key}" object payload must include "value"`,
          );
        }

        rawValue = patchValue.value;
        type = patchValue.type;
        if (type !== undefined && type !== null && typeof type !== "string") {
          throw new InvalidDocumentPropertyPatchError(
            `Property "${key}" type must be a string, null, or undefined`,
          );
        }
      }

      const value =
        type === TRIGGER_PROPERTY_TYPE
          ? serializeTriggerValue(key, rawValue)
          : Array.isArray(rawValue)
            ? rawValue
                .filter((item) => item !== null && item !== undefined)
                .map((item) => String(item))
            : String(rawValue);

      if (type === "date") {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item !== "" && Number.isNaN(new Date(item).getTime())) {
            throw new InvalidDocumentPropertyPatchError(
              `Property "${key}" is not a valid date`,
            );
          }
        }
      }

      return { kind: "update", key, value, type };
    },
  );

  const byCanonicalKey = new Map<string, DocumentPropertyPatchOperation>();
  for (const operation of operations) {
    byCanonicalKey.set(canonicalPropertyKey(operation.key), operation);
  }
  return Array.from(byCanonicalKey.values());
}

export const TRIGGER_PROPERTY_TYPE = "trigger";

export type TriggerSpec = { workflow: string } & (
  | { at: string }
  | { from: string; offsetMinutes: number }
);

export function parseTriggerSpec(key: string, value: DocumentPropertyValue): TriggerSpec {
  const invalid = (reason: string) =>
    new InvalidDocumentPropertyPatchError(`Trigger "${key}" ${reason}`);
  if (typeof value !== "string") throw invalid("must be a single JSON object");

  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw invalid("is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw invalid("must be a JSON object");
  }

  const { workflow, at, from, offsetMinutes = 0 } = parsed as Record<string, unknown>;
  if (typeof workflow !== "string" || !workflow) {
    throw invalid('needs a "workflow" document id');
  }
  if ((at === undefined) === (from === undefined)) {
    throw invalid('needs exactly one of "at" or "from"');
  }
  if (at !== undefined) {
    if (typeof at !== "string" || Number.isNaN(new Date(at).getTime())) {
      throw invalid('"at" is not a valid date');
    }
    return { workflow, at };
  }
  if (typeof from !== "string" || !from.trim()) {
    throw invalid('"from" must name a date property');
  }
  if (typeof offsetMinutes !== "number" || !Number.isFinite(offsetMinutes)) {
    throw invalid('"offsetMinutes" must be a number');
  }
  return { workflow, from: storedPropertyKey(from), offsetMinutes };
}

export function serializeTriggerValue(key: string, value: unknown): string {
  const stored =
    typeof value === "object" && value !== null
      ? JSON.stringify(value)
      : serializePropertyValue(value);
  if (stored !== "") parseTriggerSpec(key, stored);
  return stored;
}

export function readDocumentProperty(
  properties: DocumentProperties,
  key: string,
): DocumentPropertyValue | undefined {
  if (Object.hasOwn(properties, key)) return properties[key];

  const canonical = canonicalPropertyKey(key);
  const match = Object.keys(properties).find(
    (ownKey) => canonicalPropertyKey(ownKey) === canonical,
  );
  return match === undefined ? undefined : properties[match];
}

export function toDocumentProperties(
  rows: { key: string; value: string }[],
): DocumentProperties {
  return Object.fromEntries(
    rows.map((row) => [row.key, parseStoredPropertyValue(row.value)]),
  );
}

export function toDocumentPropertiesByDocument(
  rows: { documentId: string; key: string; value: string }[],
): Map<string, DocumentProperties> {
  const rowsByDocument = new Map<string, { key: string; value: string }[]>();
  for (const row of rows) {
    const existing = rowsByDocument.get(row.documentId);
    if (existing) existing.push(row);
    else rowsByDocument.set(row.documentId, [row]);
  }

  return new Map(
    Array.from(rowsByDocument, ([documentId, documentRows]) => [
      documentId,
      toDocumentProperties(documentRows),
    ]),
  );
}

export function propertyValueToText(value: DocumentPropertyValue): string {
  return Array.isArray(value) ? value.join(", ") : value;
}

export function propertyValueToScalar(
  value: DocumentPropertyValue | null | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value === null ? undefined : value;
}

export function optionalPropertyValueToText(
  value: DocumentPropertyValue | null | undefined,
): string | null {
  return value ? propertyValueToText(value) : null;
}

export function propertyValueIncludes(
  value: DocumentPropertyValue | null | undefined,
  expected: string,
): boolean {
  const values = Array.isArray(value) ? value : value ? [value] : [];
  return values.some((item) => item === expected);
}

export type PropertyType =
  | "text"
  | "select"
  | "multi-select"
  | "date"
  | "user"
  | "document"
  | typeof TRIGGER_PROPERTY_TYPE;

export interface Property {
  id: string;
  name: string;
  type: PropertyType;
  value?: DocumentPropertyValue;
}

export interface SpaceProperty {
  name: string;
  type: string | null;
}

export interface StoredPropertyKeyRow {
  key: string;
  type: string | null;
  count: number;
}

export function aggregateStoredProperties(rows: StoredPropertyKeyRow[]): SpaceProperty[] {
  const byKey = new Map<
    string,
    { spellings: Map<string, number>; type: string | null }
  >();

  for (const row of rows) {
    const canonical = canonicalPropertyKey(row.key);
    let entry = byKey.get(canonical);
    if (!entry) {
      entry = { spellings: new Map(), type: row.type || null };
      byKey.set(canonical, entry);
    }

    entry.spellings.set(row.key, (entry.spellings.get(row.key) ?? 0) + row.count);
    if (row.type && !entry.type) entry.type = row.type;
  }

  return Array.from(byKey, ([, data]) => ({
    name: prevailingSpelling(data.spellings),
    type: data.type,
  }));
}

function prevailingSpelling(spellings: Map<string, number>): string {
  return Array.from(spellings).sort(
    ([aName, aCount], [bName, bCount]) => bCount - aCount || aName.localeCompare(bName),
  )[0][0];
}
