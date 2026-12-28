import { config } from "#config";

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

function foldToAscii(text: string): string {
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

/** Names that would pass for a part of the service, or for a page of a space, as a subdomain. */
const reservedSubdomains: readonly string[] = [
  "about",
  "abuse",
  "accounts",
  "account",
  "admin",
  "administrator",
  "app",
  "apps",
  "auth",
  "autoconfig",
  "autodiscover",
  "beta",
  "billing",
  "blog",
  "bots",
  "careers",
  "cdn",
  "community",
  "company",
  "console",
  "contact",
  "dashboard",
  "demo",
  "dev",
  "developer",
  "developers",
  "dns",
  "doc",
  "documentation",
  "download",
  "downloads",
  "email",
  "enterprise",
  "events",
  "extensions",
  "faq",
  "feedback",
  "files",
  "forum",
  "ftp",
  "git",
  "graphql",
  "help",
  "home",
  "id",
  "identity",
  "images",
  "imap",
  "img",
  "info",
  "internal",
  "invite",
  "jobs",
  "legal",
  "localhost",
  "logout",
  "mail",
  "marketing",
  "marketplace",
  "mcp",
  "media",
  "mobile",
  "mx",
  "news",
  "newsletter",
  "nodes",
  "notifications",
  "ns1",
  "ns2",
  "oauth",
  "official",
  "partners",
  "pay",
  "payment",
  "payments",
  "pop",
  "postmaster",
  "press",
  "preview",
  "pricing",
  "privacy",
  "production",
  "proxy",
  "register",
  "root",
  "runner",
  "runners",
  "s",
  "sales",
  "screens",
  "search",
  "secure",
  "security",
  "settings",
  "shop",
  "signin",
  "signup",
  "smtp",
  "sso",
  "staff",
  "staging",
  "static",
  "status",
  "store",
  "support",
  "system",
  "team",
  "terms",
  "test",
  "trust",
  "update",
  "updates",
  "uploads",
  "user",
  "users",
  "vektor",
  "vektorapp",
  "vpn",
  "webhook",
  "webhooks",
  "webmail",
  "www",
  "x",
];

const MAX_SUBDOMAIN_LENGTH = 63;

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
  if (config().SPACES_DOMAIN) {
    if (reservedSubdomains.includes(slug)) {
      return `"${slug}" is reserved by Vektor — pick another slug`;
    }
    if (slug.length > MAX_SUBDOMAIN_LENGTH) {
      return `Slug must have at most ${MAX_SUBDOMAIN_LENGTH} characters`;
    }
  }
  return undefined;
}

export function canonicalSpaceSlug(input: string): string {
  return input.trim().toLowerCase();
}
