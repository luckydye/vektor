import type { ApiConfig, FetchApi } from "#agent/toolkit/config.ts";

/** For whoever has to go over the network to reach the API. */
export const fetchApiByUrl: FetchApi = (url, init) => fetch(url, init);

export function apiHeaders(config: ApiConfig, init?: HeadersInit): Headers {
  const headers = new Headers(init);
  if (config.jobToken) {
    headers.set("X-Job-Token", config.jobToken);
  } else if (config.accessToken) {
    headers.set("Authorization", `Bearer ${config.accessToken}`);
  }
  headers.set("X-Space-Id", config.spaceId);
  headers.set("X-Requested-With", "XMLHttpRequest");
  headers.set("Origin", new URL(config.apiUrl).origin);
  if (!headers.has("Accept")) headers.set("Accept", "application/json");
  return headers;
}

export async function assertApiResponse(response: Response): Promise<Response> {
  if (response.ok) return response;
  const text = await response.text();
  throw new Error(
    `Vektor API ${response.status} ${response.statusText}: ${text || "empty response"}`,
  );
}

export async function apiResponse(
  config: ApiConfig,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  return await assertApiResponse(
    await config.fetchApi(new URL(path, config.apiUrl), {
      ...init,
      headers: apiHeaders(config, init.headers),
    }),
  );
}

export async function apiRequest(
  config: ApiConfig,
  path: string,
  init: RequestInit = {},
): Promise<unknown> {
  const response = await apiResponse(config, path, init);
  const text = await response.text();
  if (!text) return null;
  return response.headers.get("Content-Type")?.includes("application/json")
    ? JSON.parse(text)
    : text;
}

type Query = Record<string, string | number | undefined>;

export function spacePath(config: ApiConfig, path: string, query: Query = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) search.set(key, String(value));
  }
  const suffix = search.size > 0 ? `?${search}` : "";
  return `/api/v1/spaces/${config.spaceId}${path}${suffix}`;
}

/** Calls the config's space, sending `body` as JSON. */
export async function spaceRequest<T = unknown>(
  config: ApiConfig,
  path: string,
  options: {
    method?: "POST" | "PUT" | "PATCH" | "DELETE";
    query?: Query;
    body?: unknown;
  } = {},
): Promise<T> {
  const { method = "GET", query, body } = options;
  return (await apiRequest(config, spacePath(config, path, query), {
    method,
    ...(body === undefined
      ? {}
      : {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  })) as T;
}
