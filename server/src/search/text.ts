export function stripMarkup(input: string): string {
  return input
    .replace(/<[^>]+>/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeText(input: string): string {
  return stripMarkup(input).toLowerCase();
}
