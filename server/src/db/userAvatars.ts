import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Database } from "#db/client/connection.ts";
import { userAvatar } from "#db/schema/userAvatar.ts";

export interface StoredUserAvatar {
  userId: string;
  contentType: string;
  bytes: Buffer;
  hash: string;
  updatedAt: Date;
}

export function userAvatarUrl(userId: string, hash: string): string {
  return `/api/v1/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(hash)}`;
}

export async function getUserAvatar(
  authDb: Database,
  userId: string,
): Promise<StoredUserAvatar | null> {
  const [row] = await authDb
    .select()
    .from(userAvatar)
    .where(eq(userAvatar.userId, userId));
  if (!row) return null;
  return {
    userId: row.userId,
    contentType: row.contentType,
    bytes: Buffer.from(row.data, "base64"),
    hash: row.hash,
    updatedAt: row.updatedAt,
  };
}

export async function saveUserAvatar(
  authDb: Database,
  userId: string,
  contentType: string,
  bytes: Buffer,
): Promise<{ hash: string; url: string }> {
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const data = bytes.toString("base64");
  const updatedAt = new Date();

  await authDb
    .insert(userAvatar)
    .values({ userId, contentType, data, hash, updatedAt })
    .onConflictDoUpdate({
      target: userAvatar.userId,
      set: { contentType, data, hash, updatedAt },
    });

  return { hash, url: userAvatarUrl(userId, hash) };
}

export async function deleteUserAvatar(
  authDb: Database,
  userId: string,
): Promise<void> {
  await authDb.delete(userAvatar).where(eq(userAvatar.userId, userId));
}
