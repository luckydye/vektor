import type { ApiRouteMethod } from "#api/server/types.ts";

export type JsonSchema = Record<string, unknown>;

export interface QueryParameterDoc {
  name: string;
  description: string;
  required?: boolean;
  schema?: JsonSchema;
}

export interface OperationDoc {
  summary: string;
  description?: string;
  query?: QueryParameterDoc[];
  requestBody?: JsonSchema;
  requestBodyRequired?: boolean;
  response?: JsonSchema;
  responseDescription?: string;
  responseStatus?: number;
  responseMediaType?: string;
}

export interface RouteDoc {
  tag: string;
  description?: string;
  params?: Record<string, string>;
  public?: boolean;
  jobToken?: boolean;
  operations: Partial<Record<ApiRouteMethod, string | OperationDoc>>;
}

export type PathItem = Record<string, JsonSchema | string>;

export interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string; license?: JsonSchema };
  servers: { url: string; description?: string }[];
  tags: { name: string; description?: string }[];
  paths: Record<string, PathItem>;
  components: JsonSchema;
  security: Record<string, string[]>[];
}
