import { useLocation, useParams } from "@solidjs/router";
import { type Accessor, createContext, useContext } from "solid-js";

export const SsrUrlContext = createContext<string>("");

export function useRoute(): {
  pathname: Accessor<string>;
  documentSlug: Accessor<string>;
} {
  const ssrUrl = useContext(SsrUrlContext);

  return {
    pathname: () => useLocation().pathname || ssrUrl,
    documentSlug: () => {
      const params = useParams<{ documentSlug?: string }>();
      if (params.documentSlug) return params.documentSlug;
      if (!useLocation().pathname) {
        const match = ssrUrl.match(/\/doc\/(.+)$/);
        return match ? match[1] : "";
      }
      return "";
    },
  };
}
