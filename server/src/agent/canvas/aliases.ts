import type { CanvasEditSummary } from "#agent/canvas/edit.ts";

type Aliases = Record<string, string> | undefined;

/** Puts the real element ids in an operation written with the comment's aliases. */
export function translateOperation(operation: unknown, aliases: Aliases): unknown {
  if (
    !aliases ||
    !operation ||
    typeof operation !== "object" ||
    Array.isArray(operation)
  ) {
    return operation;
  }
  const selection = [...new Set(Object.values(aliases))];
  const translate = (value: unknown): unknown =>
    typeof value === "string" ? (aliases[value] ?? value) : value;
  const targets = new Set([
    "patch",
    "update",
    "delete",
    "align",
    "distribute",
    "front",
    "back",
  ]);
  const next = { ...(operation as Record<string, unknown>) };
  const targetsSelection = targets.has(String(next.op));
  // A comment edits the elements it is attached to by default when id/ids are
  // omitted, while still allowing per-element targeting via alias or real id.
  if (targetsSelection) {
    const hasId = typeof next.id === "string" && next.id.length > 0;
    const hasIds = Array.isArray(next.ids) && next.ids.length > 0;
    if (hasId) {
      next.id = translate(next.id);
    }
    if (hasIds) {
      next.ids = (next.ids as unknown[]).map(translate);
    }
    if (!hasId && !hasIds && selection.length > 0) {
      next.ids = selection;
      delete next.id;
    }
  }
  for (const key of ["from", "to"]) {
    const value = next[key];
    if (typeof value === "string") {
      next[key] = translate(value);
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      const endpoint = { ...(value as Record<string, unknown>) };
      if (typeof endpoint.id === "string") endpoint.id = translate(endpoint.id);
      next[key] = endpoint;
    }
  }
  if (typeof next.in === "string") {
    const parent = translate(next.in);
    if (!targetsSelection) next.in = parent;
    else if (typeof parent === "string" && selection.includes(parent)) next.in = parent;
    else delete next.in;
  }
  return next;
}

/** Names elements in a summary by the aliases the model knows them by. */
export function aliasSummary(
  summary: CanvasEditSummary,
  aliases: Aliases,
): CanvasEditSummary {
  if (!aliases) return summary;
  const reverse = new Map(Object.entries(aliases).map(([alias, id]) => [id, alias]));
  const mapId = (id: string) => reverse.get(id) ?? id;
  const mapText = (text: string) => {
    let out = text;
    for (const [id, alias] of reverse) out = out.replaceAll(id, alias);
    return out;
  };
  return {
    ...summary,
    created: summary.created.map(mapId),
    changed: summary.changed.map(mapId),
    warnings: summary.warnings.map(mapText),
    errors: summary.errors.map((entry) => ({
      ...entry,
      error: mapText(entry.error),
    })),
  };
}
