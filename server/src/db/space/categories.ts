import { invoke } from "#core/client.ts";
import type { SpaceStore } from "#db/client/store.ts";
import type { CategoryDocumentSort } from "#documents/categorySort.ts";

export interface Category {
  id: string;
  name: string;
  slug: string;
  description?: string;
  color?: string;
  icon?: string;
  /** Unset is alphanumeric. */
  documentSort?: CategoryDocumentSort;
  /** How many root documents the sidebar shows before "Show more"; unset shows all. */
  documentLimit?: number;
  order: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface CategoryInput {
  name: string;
  slug: string;
  description?: string;
  color?: string;
  icon?: string;
  documentSort?: CategoryDocumentSort;
  documentLimit?: number;
}

export class CategorySlugTakenError extends Error {
  constructor(slug: string) {
    super(`Category with slug "${slug}" already exists`);
  }
}

type CoreCategory = Omit<Category, "createdAt" | "updatedAt"> & {
  createdAt: number;
  updatedAt: number;
};

function toCategory(row: CoreCategory): Category {
  return {
    ...row,
    description: row.description || undefined,
    color: row.color || undefined,
    icon: row.icon || undefined,
    documentLimit: row.documentLimit || undefined,
    createdAt: new Date(row.createdAt * 1000),
    updatedAt: new Date(row.updatedAt * 1000),
  };
}

function slugConflict(error: unknown, slug: string): never {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("already exists")) throw new CategorySlugTakenError(slug);
  throw error;
}

export async function createCategory(
  s: SpaceStore,
  input: CategoryInput,
): Promise<Category> {
  try {
    const created = await invoke<CoreCategory>(s, "categories.create", { ...input });
    return toCategory(created);
  } catch (error) {
    slugConflict(error, input.slug);
  }
}

export async function getCategory(s: SpaceStore, id: string): Promise<Category | null> {
  const row = await invoke<CoreCategory | null>(s, "categories.get", { id });
  return row ? toCategory(row) : null;
}

export async function getCategoryBySlug(
  s: SpaceStore,
  slug: string,
): Promise<Category | null> {
  const row = await invoke<CoreCategory | null>(s, "categories.getBySlug", {
    slug,
  });
  return row ? toCategory(row) : null;
}

export async function listCategories(s: SpaceStore): Promise<Category[]> {
  const rows = await invoke<CoreCategory[]>(s, "categories.list");
  return rows.map(toCategory);
}

export async function updateCategory(
  s: SpaceStore,
  id: string,
  input: CategoryInput,
): Promise<Category | null> {
  try {
    const row = await invoke<CoreCategory | null>(s, "categories.update", {
      id,
      ...input,
    });
    return row ? toCategory(row) : null;
  } catch (error) {
    slugConflict(error, input.slug);
  }
}

export async function deleteCategory(s: SpaceStore, id: string): Promise<boolean> {
  return invoke<boolean>(s, "categories.delete", { id });
}

export async function reorderCategories(
  s: SpaceStore,
  categoryIds: string[],
): Promise<boolean> {
  return invoke<boolean>(s, "categories.reorder", { categoryIds });
}
