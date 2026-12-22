export const MODERN_VERSION = "2026-07-28";
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
export const CLIENT_INFO = { name: "vektor", version: "1.0.0" };

const UNSUPPORTED_VERSION = -32022;
/** Header mismatch, missing client capability and unsupported version: only modern servers answer these. */
const MODERN_ERRORS = new Set([-32020, -32021, UNSUPPORTED_VERSION]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class McpRpcError extends Error {
  readonly isModern: boolean;
  readonly supportedVersions: string[];

  constructor(method: string, { code, message, data }: Record<string, unknown>) {
    super(`MCP ${method} failed (${code}): ${message ?? "unknown error"}`);
    this.name = "McpRpcError";
    this.isModern = MODERN_ERRORS.has(Number(code));
    const supported = code === UNSUPPORTED_VERSION && isRecord(data) && data.supported;
    this.supportedVersions = Array.isArray(supported) ? supported.map(String) : [];
  }
}

export class McpHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`The MCP server answered HTTP ${status}: ${body.slice(0, 300)}`);
    this.name = "McpHttpError";
  }
}
