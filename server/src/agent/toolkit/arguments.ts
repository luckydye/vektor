export function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function expectString(args: Record<string, unknown>, key: string): string;
export function expectString(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): string | undefined;
export function expectString(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null || (options.optional && value === "")) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${key} must be a non-empty string`);
  }
  return value;
}

export function expectNumber(args: Record<string, unknown>, key: string): number;
export function expectNumber(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): number | undefined;
export function expectNumber(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number`);
  }
  return value;
}

export function expectObject(
  args: Record<string, unknown>,
  key: string,
): Record<string, unknown>;
export function expectObject(
  args: Record<string, unknown>,
  key: string,
  options: { optional: true },
): Record<string, unknown> | undefined;
export function expectObject(
  args: Record<string, unknown>,
  key: string,
  options: { optional?: boolean } = {},
): Record<string, unknown> | undefined {
  const value = args[key];
  if (value === undefined || value === null) {
    if (options.optional) {
      return undefined;
    }
    throw new Error(`${key} is required`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${key} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function expectStringArray(
  args: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || !item.trim())
  ) {
    throw new Error(`${key} must be an array of non-empty strings`);
  }
  return value;
}
