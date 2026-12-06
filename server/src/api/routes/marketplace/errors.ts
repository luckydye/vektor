import { errorResponse } from "#api/http.ts";
import { RegistryError } from "#extensions/registry.ts";

export function registryErrorResponse(error: unknown): Response {
  if (error instanceof RegistryError) {
    return errorResponse(error.message, error.status);
  }
  throw error;
}
