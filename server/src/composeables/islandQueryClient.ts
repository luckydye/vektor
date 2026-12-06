import { QueryClient, setFallbackQueryClient } from "./query.ts";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        gcTime: 1000 * 30,
        staleTime: 1000 * 30,
      },
    },
  });
}

const browserQueryClient = typeof window === "undefined" ? null : createQueryClient();

if (browserQueryClient) setFallbackQueryClient(browserQueryClient);

export function islandQueryClient(): QueryClient {
  return browserQueryClient ?? createQueryClient();
}
