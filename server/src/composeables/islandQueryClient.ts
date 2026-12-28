import { isServer } from "solid-js/web";
import { QueryClient, setFallbackQueryClient } from "./query.ts";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // A rendered page drops its client at once, and a timer would keep the server's process awake.
        gcTime: isServer ? undefined : 1000 * 30,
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
