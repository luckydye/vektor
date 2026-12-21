import type { Editor } from "@tiptap/core";

export type SuggestionItem = {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  [key: string]: unknown;
};

export type SuggestionProvider = {
  char: string;
  items: (query: string) => Promise<SuggestionItem[]> | SuggestionItem[];
  onSelect: (item: SuggestionItem, editor: Editor) => void;
};

export const suggestionProviders = new Map<string, SuggestionProvider>();

export function registerSuggestionProvider(
  id: string,
  provider: SuggestionProvider,
): void {
  suggestionProviders.set(id, provider);
}

export function unregisterSuggestionProvider(id: string): void {
  suggestionProviders.delete(id);
}
