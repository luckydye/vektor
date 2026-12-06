import { jsonResponse } from "#api/http.ts";

export function documentEtag(changeSeq: number): string {
  return `"${changeSeq}"`;
}

export function revisionEtag(rev: number): string {
  return `"rev-${rev}"`;
}

export function matchesWeak(header: string, etag: string): boolean {
  const strip = (value: string) => value.trim().replace(/^W\//, "");
  if (header.trim() === "*") return true;
  return header.split(",").some((candidate) => strip(candidate) === strip(etag));
}

export function expectedSeqs(header: string): number[] | "any" {
  if (header.trim() === "*") return "any";
  return header
    .split(",")
    .map((candidate) => /^"(\d+)"$/.exec(candidate.trim())?.[1])
    .filter((digits): digits is string => digits !== undefined)
    .map(Number);
}

export const PRIVATE_REVALIDATE = "private, must-revalidate";

export function notModified(etag: string, vary?: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      "Cache-Control": PRIVATE_REVALIDATE,
      ...(vary ? { Vary: vary } : {}),
    },
  });
}

export function preconditionFailed(current: unknown, etag: string): Response {
  return jsonResponse({ error: "Document has changed", document: current }, 412, {
    ETag: etag,
  });
}
