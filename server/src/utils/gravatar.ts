import { createHash } from "node:crypto";
import { config } from "#config";

const gravatarSize = 256;

function gravatarHost(): string | null {
  const raw = config().GRAVATAR_URL?.trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href.replace(/\/+$/, "");
    }
  } catch {}

  return null;
}

function gravatarUrl(host: string, email: string): string {
  const hash = createHash("md5").update(email.trim().toLowerCase()).digest("hex");
  return `${host}/avatar/${hash}?d=404&s=${gravatarSize}`;
}

export function resolveProfileImage(user: {
  email?: string | null;
  image?: string | null;
}): string | null {
  if (user.image) return user.image;
  if (!user.email) return null;

  const host = gravatarHost();
  return host ? gravatarUrl(host, user.email) : null;
}
