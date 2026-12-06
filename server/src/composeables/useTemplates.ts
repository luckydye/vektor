import { createMemo } from "solid-js";
import { api } from "#api/client.ts";
import { optionalPropertyValueToText } from "#documents/properties.ts";
import { type DocumentTemplate, templatePropertyKey } from "#documents/templates.ts";
import { templatePreviewText } from "#editor/templates.ts";
import { useQuery } from "./query.ts";
import { useSpace } from "./useSpace.ts";

const templateFilter = JSON.stringify([{ key: templatePropertyKey, value: null }]);

const templateLimit = 100;

export function useTemplates() {
  const { currentSpaceId: spaceId } = useSpace();

  const {
    data,
    isPending: isLoading,
    error,
  } = useQuery({
    queryKey: createMemo(() => ["wiki_templates", spaceId()]),
    queryFn: async (): Promise<DocumentTemplate[]> => {
      const currentSpaceId = spaceId();
      if (!currentSpaceId) throw new Error("No space ID");

      const response = await api.search.get(currentSpaceId, {
        filters: templateFilter,
        limit: templateLimit,
      });

      const richTextResults = response.results.filter(
        (result) => (result.type ?? "document") === "document",
      );

      return richTextResults
        .map((result) => ({
          id: result.id,
          title: optionalPropertyValueToText(result.properties.title) || "Untitled",
          description: templatePreviewText(result.content),
          content: result.content,
        }))
        .sort((left, right) => left.title.localeCompare(right.title));
    },
    enabled: createMemo(() => !!spaceId()),
  });

  const templates = createMemo(() => data() ?? []);

  return { templates, isLoading, error };
}
