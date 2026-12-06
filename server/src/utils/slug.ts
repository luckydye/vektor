const latinLetterExpansions: Readonly<Record<string, string>> = {
  æ: "ae",
  œ: "oe",
  ø: "o",
  ß: "ss",
  þ: "th",
  ð: "d",
  đ: "d",
  ħ: "h",
  ı: "i",
  ł: "l",
  ŋ: "n",
  ŧ: "t",
};

const latinLetterExpansionPattern = new RegExp(
  `[${Object.keys(latinLetterExpansions).join("")}]`,
  "gu",
);

export function foldToAscii(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(
      latinLetterExpansionPattern,
      (letter) => latinLetterExpansions[letter] ?? letter,
    );
}

export function slugify(text: string) {
  return foldToAscii(text)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const reservedDocumentSlugs: readonly string[] = ["new"];

export function isReservedDocumentSlug(slug: string): boolean {
  return reservedDocumentSlugs.includes(slug);
}

export const reservedSpaceSlugs: readonly string[] = [
  "404",
  "desktop-login",
  "docs",
  "login",
  "new",
  "spaces",
  "api",
  ".well-known",
  "metrics",
  "assets",
  "onboarding",
  "favicon.ico",
  "robots.txt",
  "manifest.json",
  "manifest.dev.json",
  "sw.js",
  "llms.txt",
  "favicon_dark.png",
  "favicon_light.png",
  "favicon_dev.png",
  "180x180.png",
  "180x180_dev.png",
  "192x192.png",
  "192x192_dev.png",
  "512x512.png",
  "512x512_dev.png",
];

export function isReservedSpaceSlug(slug: string): boolean {
  return reservedSpaceSlugs.includes(slug.toLowerCase());
}

export function spaceSlugRejection(input: string): string | undefined {
  const trimmed = input.trim();
  const slug = slugify(trimmed);

  if (!slug) {
    return "Slug must contain at least one lowercase letter or number";
  }
  if (slug !== trimmed.toLowerCase()) {
    return `Slug must be lowercase letters, numbers and single inner hyphens — try "${slug}"`;
  }
  if (isReservedSpaceSlug(slug)) {
    return `"${slug}" is reserved by Vektor — pick another slug`;
  }
  return undefined;
}

export function canonicalSpaceSlug(input: string): string {
  return input.trim().toLowerCase();
}
