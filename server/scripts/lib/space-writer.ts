import { Database as SqliteDatabase } from "bun:sqlite";
import { existsSync } from "node:fs";
import { sql } from "drizzle-orm";
import { initSpaceDbSchema } from "#db/client/init.ts";
import { createId } from "#db/ids.ts";
import {
  acl,
  category,
  document,
  file,
  preference,
  property,
  spaceMetadata,
} from "#db/schema/space.ts";
import {
  closeDatabase,
  createDatabase,
  getAuthDatabaseUrl,
  getDatabaseFilePath,
} from "#platform/bun/database.ts";
import type { Platform } from "#platform/platform.ts";
import { buildDocumentSearchText } from "#search/embedding.ts";
import { htmlToPlainText } from "#utils/html.ts";
import { slugify } from "#utils/slug.ts";
import { spacePreferenceKeys } from "#utils/spacePreferences.ts";
import type { UploadStore } from "./uploads.ts";

export interface SourcePage {
  key: string;
  path: string[];
  title: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface PlannedPage<T extends SourcePage = SourcePage> {
  id: string;
  slug: string;
  page: T;
}

export function pathKey(path: string[]): string {
  return path.join("\u0000");
}

export class Report {
  readonly unresolvedAttachments = new Set<string>();
  readonly unresolvedPages = new Set<string>();
  readonly residue: string[] = [];
  readonly dropped = new Map<string, number>();
  readonly flattened = new Map<string, number>();
  suffixedSlugs = 0;
  keptSections = 0;
  orphanedWrapper: string | null = null;
  wrapperDropped = false;

  drop(name: string, count = 1): void {
    this.dropped.set(name, (this.dropped.get(name) ?? 0) + count);
  }

  flatten(name: string, count = 1): void {
    this.flattened.set(name, (this.flattened.get(name) ?? 0) + count);
  }
}

export function transliterate(value: string): string {
  return value
    .replace(/ß/g, "ss")
    .replace(/æ/gi, "ae")
    .replace(/ø/gi, "o")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

function uniqueSlug(title: string, taken: Set<string>, report: Report): string {
  const base = slugify(transliterate(title)) || "page";
  let slug = base;
  for (let counter = 1; taken.has(slug); counter++) slug = `${base}-${counter}`;
  if (slug !== base) report.suffixedSlugs++;
  taken.add(slug);
  return slug;
}

export interface Section {
  id: string;
  slug: string;
  title: string;
  path: string[];
}

export interface SpacePlan<T extends SourcePage = SourcePage> {
  spaceId: string;
  spaceSlug: string;
  entries: PlannedPage<T>[];
  byPath: Map<string, PlannedPage<T>>;
  bySuffix: Map<string, PlannedPage<T> | null>;
  parentOf(page: T, skip?: Set<string>, minDepth?: number): string | null;
  sections: Section[];
  sectionOf(page: T): Section | null;
  docPath(slug: string): string;
}

export function newSpaceId(): string {
  return createId("space");
}

export function planSpace<T extends SourcePage>(
  pages: T[],
  spaceSlug: string,
  report: Report,
  spaceId = newSpaceId(),
): SpacePlan<T> {
  const ordered = [...pages].sort(
    (a, b) => a.path.length - b.path.length || a.key.localeCompare(b.key),
  );

  const taken = new Set<string>();
  const byPath = new Map<string, PlannedPage<T>>();
  for (const page of ordered) {
    page.title = page.title || page.path.at(-1) || "Untitled";
    byPath.set(pathKey(page.path), {
      id: createId("document"),
      slug: uniqueSlug(page.title, taken, report),
      page,
    });
  }

  const bySuffix = new Map<string, PlannedPage<T> | null>();
  for (const entry of byPath.values()) {
    const suffix = pathKey(entry.page.path.slice(1));
    if (suffix) bySuffix.set(suffix, bySuffix.has(suffix) ? null : entry);
  }

  const parentOf = (page: T, skip?: Set<string>, minDepth = 1): string | null => {
    for (
      let path = page.path.slice(0, -1);
      path.length >= minDepth;
      path = path.slice(0, -1)
    ) {
      const ancestor = byPath.get(pathKey(path));
      if (ancestor && !skip?.has(ancestor.id)) return ancestor.id;
    }
    return null;
  };

  const entries = [...byPath.values()];
  const roots = entries.filter((entry) => parentOf(entry.page) === null);
  const asSection = (entry: PlannedPage<T>): Section => ({
    id: entry.id,
    slug: entry.slug,
    title: entry.page.title,
    path: entry.page.path,
  });

  const sections: Section[] = [];
  if (roots.length === 1) {
    const depth = roots[0].page.path.length + 1;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.page.path.length < depth) continue;
      const path = entry.page.path.slice(0, depth);
      const key = pathKey(path);
      if (seen.has(key)) continue;
      seen.add(key);
      const occupant = byPath.get(key);
      const title = path.at(-1) ?? "";
      sections.push(
        occupant
          ? asSection(occupant)
          : {
              id: createId("document"),
              slug: uniqueSlug(title, taken, report),
              title,
              path,
            },
      );
    }
  } else {
    sections.push(...roots.map(asSection));
  }
  sections.sort((a, b) => a.title.localeCompare(b.title));

  const sectionPaths = new Map(
    sections.map((section) => [pathKey(section.path), section]),
  );
  const sectionOf = (page: T): Section | null => {
    for (let path = page.path; path.length > 0; path = path.slice(0, -1)) {
      const section = sectionPaths.get(pathKey(path));
      if (section) return section;
    }
    return null;
  };

  return {
    spaceId,
    spaceSlug,
    entries,
    byPath,
    bySuffix,
    parentOf,
    sections,
    sectionOf,
    docPath: (slug) => `/${spaceSlug}/doc/${slug}`,
  };
}

export function assertSlugAvailable(slug: string): void {
  const authPath = getDatabaseFilePath(getAuthDatabaseUrl());
  if (!authPath || !existsSync(authPath)) return;

  const auth = new SqliteDatabase(authPath, { readonly: true });
  try {
    const taken = auth
      .query("select space_id from space_index where slug = ? and status = 'active'")
      .get(slug) as { space_id: string } | null;
    if (taken) {
      throw new Error(
        `Space slug "${slug}" is already used by ${taken.space_id} in ${authPath}. ` +
          "Pass a different --slug.",
      );
    }
  } finally {
    auth.close();
  }
}

function verifyWritten(path: string, expected: Record<string, number>): void {
  const check = new SqliteDatabase(path, { readonly: true });
  try {
    for (const [table, want] of Object.entries(expected)) {
      const { n } = check.query(`select count(*) as n from ${table}`).get() as {
        n: number;
      };
      if (n !== want) {
        throw new Error(`Wrote ${want} ${table} rows but the database holds ${n}`);
      }
    }
  } finally {
    check.close();
  }
}

export function isBlank(html: string): boolean {
  if (/<(img|table|pre|video|file-attachment|hr|html-block)\b/.test(html)) return false;
  return htmlToPlainText(html).trim() === "";
}

export interface WriteOptions {
  out: string;
  name: string;
  owner: string;
  dropWrapper?: boolean;
}

export interface WriteResult {
  documents: number;
  categories: number;
  replaced: number;
}

export async function writeSpace<T extends SourcePage>(
  platform: Platform,
  plan: SpacePlan<T>,
  bodies: Map<string, string>,
  uploads: UploadStore,
  options: WriteOptions,
  report: Report,
): Promise<WriteResult> {
  const now = new Date();
  const db = createDatabase(`file:${options.out}`);
  await initSpaceDbSchema(platform, db, { local: true });

  await db.insert(spaceMetadata).values({
    id: plan.spaceId,
    name: options.name,
    slug: plan.spaceSlug,
    createdBy: options.owner,
    createdAt: now,
    updatedAt: now,
  });

  for (const [key, value] of Object.entries({
    brandColor: "#1e293b",
    [spacePreferenceKeys.workflowCreationEnabled]: "true",
  })) {
    await db
      .insert(preference)
      .values({ id: createId("preference"), key, value, createdAt: now, updatedAt: now });
  }

  await db.insert(acl).values({
    resourceType: "space",
    resourceId: plan.spaceId,
    userId: options.owner,
    permission: "owner",
    createdAt: now,
    updatedAt: now,
  });

  const replaced = new Set(
    plan.sections
      .filter((section) => isBlank(bodies.get(section.id) ?? ""))
      .map((section) => section.id),
  );
  report.keptSections = plan.sections.length - replaced.size;

  const roots = plan.entries.filter((entry) => plan.parentOf(entry.page) === null);
  const wrapper =
    roots.length === 1 && !plan.sections.some((section) => section.id === roots[0].id)
      ? roots[0]
      : null;
  if (wrapper) {
    const empty = isBlank(bodies.get(wrapper.id) ?? "");
    if (empty || options.dropWrapper) replaced.add(wrapper.id);
    if (!empty) {
      report.orphanedWrapper = wrapper.page.title;
      report.wrapperDropped = options.dropWrapper === true;
    }
  }

  for (const [order, section] of plan.sections.entries()) {
    await db.insert(category).values({
      id: createId("category"),
      name: section.title,
      slug: section.slug,
      description: null,
      color: null,
      icon: null,
      order,
      createdAt: now,
      updatedAt: now,
    });
  }

  const categoryOf = new Map<string, string>();
  for (const { id, page } of plan.byPath.values()) {
    const section = plan.sectionOf(page);
    if (!section) continue;
    if (!replaced.has(section.id)) {
      if (id === section.id) categoryOf.set(id, section.slug);
      continue;
    }
    if (plan.parentOf(page, replaced, section.path.length) === null) {
      categoryOf.set(id, section.slug);
    }
  }

  for (const { id, slug, page } of plan.byPath.values()) {
    if (replaced.has(id)) continue;

    const body = bodies.get(id) ?? "";
    const properties: Record<string, string> = { title: page.title };
    const sectionSlug = categoryOf.get(id);
    if (sectionSlug) properties.category = sectionSlug;

    const section = plan.sectionOf(page);
    const parentId = plan.parentOf(page, replaced, section?.path.length ?? 1);

    await db.insert(document).values({
      id,
      slug,
      type: null,
      content: body,
      searchText: buildDocumentSearchText(body, properties),
      currentRev: 0,
      publishedRev: null,
      parentId,
      archived: false,
      readonly: false,
      createdBy: options.owner,
      createdAt: page.createdAt,
      updatedAt: page.updatedAt,
    });

    for (const [key, value] of Object.entries(properties)) {
      await db.insert(property).values({
        id: createId("property"),
        documentId: id,
        key,
        value,
        type: null,
        createdAt: page.createdAt,
        updatedAt: page.updatedAt,
      });
    }
  }

  for (const upload of uploads.rows()) {
    await db.insert(file).values({
      path: upload.key,
      documentId: null,
      originalName: upload.name,
      mimeType: upload.mimeType,
      url: upload.url,
      updatedAt: now,
      extractedText: null,
    });
  }

  await db.run(sql.raw("PRAGMA wal_checkpoint(TRUNCATE)"));
  await db.run(sql.raw("PRAGMA journal_mode = DELETE"));
  closeDatabase(db);

  const documents = [...plan.byPath.values()].filter(
    ({ id }) => !replaced.has(id),
  ).length;
  verifyWritten(options.out, {
    document: documents,
    category: plan.sections.length,
    file: uploads.size,
  });

  return {
    documents,
    categories: plan.sections.length,
    replaced: plan.byPath.size - documents,
  };
}

export function printSummary(
  plan: SpacePlan,
  result: WriteResult,
  uploads: UploadStore,
  options: WriteOptions & { uploadsRoot: string },
  report: Report,
): void {
  console.log(`\nWrote ${options.out}`);
  console.log(`  space     ${options.name} (${plan.spaceSlug}), id ${plan.spaceId}`);
  console.log(`  owner     ${options.owner}`);
  console.log(
    `  documents ${result.documents} in ${result.categories} categories` +
      ` (${result.replaced} empty branch pages replaced by their category)`,
  );
  console.log(
    `  uploads   ${uploads.size} in ${options.uploadsRoot}` +
      (uploads.skipped.length ? ` (${uploads.skipped.length} skipped as too large)` : ""),
  );

  if (report.orphanedWrapper) {
    console.log(
      report.wrapperDropped
        ? `  dropped the export's wrapper page "${report.orphanedWrapper}" and its text, as asked`
        : `  "${report.orphanedWrapper}" is the export's wrapper page and has its own text,` +
            " so it is stored but sits under no category",
    );
  }
  if (report.keptSections) {
    console.log(
      `  ${report.keptSections} branch pages kept as documents because they have their own text`,
    );
  }
  if (report.suffixedSlugs) {
    console.log(`  ${report.suffixedSlugs} duplicate titles got a numbered slug`);
  }
  if (report.unresolvedPages.size) {
    console.log(
      `  ${report.unresolvedPages.size} page links point outside the export and became plain text:`,
    );
    for (const ref of [...report.unresolvedPages].slice(0, 5))
      console.log(`      ${ref}`);
  }
  if (report.flattened.size) {
    const flat = [...report.flattened].sort((a, b) => b[1] - a[1]);
    console.log(
      `  flattened (body kept, framing lost): ${flat
        .map(([name, n]) => `${name} (${n})`)
        .join(", ")}`,
    );
  }
  if (report.dropped.size) {
    const dropped = [...report.dropped].sort((a, b) => b[1] - a[1]);
    console.log(`  dropped: ${dropped.map(([name, n]) => `${name} (${n})`).join(", ")}`);
  }
  if (report.residue.length) {
    console.log(`  ${report.residue.length} bodies still look like they hold markup:`);
    for (const note of report.residue.slice(0, 5)) console.log(`      ${note}`);
  }
  if (uploads.skipped.length) {
    console.log(`  skipped as too large:`);
    for (const name of uploads.skipped.slice(0, 5)) console.log(`      ${name}`);
  }
  if (report.unresolvedAttachments.size) {
    console.log(
      `  WARNING: ${report.unresolvedAttachments.size} attachment references did not resolve:`,
    );
    for (const name of [...report.unresolvedAttachments].slice(0, 10)) {
      console.log(`      ${name}`);
    }
  }

  console.log("\nInstall with:");
  console.log(`  mv ${options.out} data/spaces/${plan.spaceId}.db`);
  console.log("  # restart the server — local space databases are indexed on startup");
}
