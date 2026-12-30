import { queryRecipes } from "#agent/recipes/recipes.ts";
import type { VektorTool } from "#agent/toolkit/tool.ts";

export const recipes: VektorTool = {
  name: "recipes",
  description:
    "List, search, or fetch a step-by-step playbook for a common task (editing " +
    "documents, canvases, workflows, uploads, etc). Call with no arguments to list " +
    "all recipes.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: 'Exact recipe name to fetch, e.g. "canvas".',
      },
      search: {
        type: "string",
        description: "Search terms to find a recipe by keyword.",
      },
    },
  },
  // A recipe that loses its middle makes the model guess what it said.
  maxResultChars: Number.POSITIVE_INFINITY,
  run({ name, search }) {
    if (name !== undefined && typeof name !== "string") {
      throw new Error('recipes "name" must be a string.');
    }
    if (search !== undefined && typeof search !== "string") {
      throw new Error('recipes "search" must be a string.');
    }
    return queryRecipes({ name, search });
  },
};
